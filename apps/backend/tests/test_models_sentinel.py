"""The opaque documentKey never reaches logs, audit, events or error bodies (brief decision 2)."""

from __future__ import annotations

import logging
import uuid

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.leak_scan import columns_containing, log_text, response_text
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token
from tests.test_models_bind import World, bind, conforms
from tests.test_models_list import conforms as list_conforms


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


# The column is the binding itself; the idempotency record holds the stored 201 body for replay.
ALLOWED = {("model_bindings", "document_key"), ("idempotency_records", "response_body")}


def sentinel() -> str:
    return "sentinel-docKey-" + uuid.uuid4().hex


def test_scanner_detects_a_planted_sentinel(
    db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    s = sentinel()
    w = World(db_engine)
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO audit_records (id, tenant_id, project_id, actor_id, action, "
                "entity_id, entity_revision, outcome, correlation_id, occurred_at, reason) "
                "VALUES (gen_random_uuid(), :t, NULL, :u, 'model.bind', "
                "gen_random_uuid(), 1, 'SUCCEEDED', gen_random_uuid(), now(), :r)"
            ),
            {"t": w.tenant, "u": w.user, "r": f"planted {s}"},
        )
    assert columns_containing(db_engine, [s]) == {("audit_records", "reason", s)}
    caplog.set_level(logging.DEBUG)
    logging.getLogger("planted").warning("leaked %s", s)
    assert s in log_text(caplog.records)
    assert s in response_text(httpx.Response(409, json={"details": s}))


def test_document_key_stays_in_its_column_and_replay_record(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    w = World(db_engine)
    key, other_key = sentinel(), sentinel()
    body = w.body(documentKey=key)
    idem = str(uuid.uuid4())

    first = bind(client, w.sub, w.project, body, idem)
    assert first.status_code == 201, first.text
    assert first.json()["documentKey"] == key
    replay = bind(client, w.sub, w.project, body, idem)
    assert replay.status_code == 201 and replay.json() == first.json()

    second = project(db_engine, w.tenant)
    member(db_engine, w.tenant, second, w.user, "PROJECT_MANAGER")
    assert bind(client, w.sub, w.project, w.body(documentKey=other_key)).status_code == 201

    errors = [
        (bind(client, w.sub, w.project, body), 409, "MODEL_ALREADY_BOUND"),
        (bind(client, w.sub, second, body), 409, "MODEL_BOUND_ELSEWHERE"),
        (bind(client, w.sub, second, {**body, "deviceSessionId": str(uuid.uuid4())}), 409, ""),
        (
            bind(
                client, w.sub, w.project, w.body(documentKey=key, deviceSessionId=str(uuid.uuid4()))
            ),
            422,
            "DEVICE_SESSION_INVALID",
        ),
        (
            bind(client, w.sub, w.project, w.body(documentKey=key, identityKind="SESSION_ONLY")),
            422,
            "SESSION_ONLY_NOT_SHARED",
        ),
    ]
    errors.pop(2)  # a bad device on a duplicate key is not a distinct path
    for resp, status, code in errors:
        conforms(client, resp)
        assert (resp.status_code, resp.json()["code"]) == (status, code), resp.text

    listed = client.get(
        f"/v2/projects/{w.project}/models", params={"q": "Tower"}, headers=token(w.sub)
    )
    assert listed.status_code == 200 and len(listed.json()["items"]) == 2, listed.text
    list_conforms(client, listed)

    keys = [key, other_key]
    logs = log_text(caplog.records)
    assert logs
    bodies = "\n".join(response_text(r) for r, _, _ in errors)
    for k in keys:
        assert k not in logs
        assert k not in bodies
    hits = {(t, c) for t, c, _ in columns_containing(db_engine, keys)}
    assert hits <= ALLOWED
    assert ("model_bindings", "document_key") in hits

"""bindModel on real PostgreSQL."""

from __future__ import annotations

import json
import uuid
from datetime import timedelta
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.ports import ModelBindingRow
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_devices_repo import _device, _revoked, _store


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


class World:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine
        self.tenant = tenant(engine)
        self.user, self.sub = user(engine, self.tenant)
        self.project = project(engine, self.tenant)
        member(engine, self.tenant, self.project, self.user, "PROJECT_MANAGER")
        self.device = self.new_device()

    def new_device(self, **overrides: Any) -> uuid.UUID:
        row = _device(self.tenant, self.user, **overrides)
        _store(self.engine, row)
        return row.device_id

    def body(self, **extra: Any) -> dict[str, Any]:
        return {
            "documentKey": f"doc-{uuid.uuid4()}",
            "identityKind": "CENTRAL",
            "deviceSessionId": str(self.device),
            "displayName": "Tower",
            **extra,
        }


def bind(
    client: TestClient,
    sub: str,
    project_id: object,
    body: Any,
    key: str | None = None,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    h = {**token(sub), "Idempotency-Key": key or str(uuid.uuid4())}
    if headers is not None:
        h = headers
    resp: httpx.Response = client.post(f"/v2/projects/{project_id}/models", json=body, headers=h)
    return resp


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "bindModel", resp)


def rows(engine: Engine, table: str = "model_bindings", where: str = "true") -> int:
    with engine.begin() as conn:
        return int(conn.execute(text(f"SELECT count(*) FROM {table} WHERE {where}")).scalar_one())


def test_manager_binds(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    body = w.body(discipline="ARCH")
    resp = bind(client, w.sub, w.project, body)
    conforms(client, resp)
    assert resp.status_code == 201, resp.text
    out = resp.json()
    assert out["state"] == "CLOSED" and out["revision"] == 1
    assert out["projectId"] == str(w.project) and out["documentKey"] == body["documentKey"]
    assert "discipline" not in out
    uuid.UUID(out["lineageId"])
    assert resp.headers["ETag"]
    with db_engine.begin() as conn:
        audit = conn.execute(
            text("SELECT action, reason, entity_id FROM audit_records WHERE action = 'model.bind'")
        ).all()
        stored = conn.execute(
            text("SELECT bound_by_user_id, bound_by_device_id, discipline FROM model_bindings")
        ).one()
    assert len(audit) == 1 and str(audit[0].entity_id) == out["id"]
    assert json.loads(audit[0].reason) == {"modelId": out["id"], "identityKind": "CENTRAL"}
    assert body["documentKey"] not in audit[0].reason
    assert (stored.bound_by_user_id, stored.bound_by_device_id) == (w.user, w.device)
    assert stored.discipline == "ARCH"


def test_replay_returns_stored_response(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    body, key = w.body(), str(uuid.uuid4())
    first = bind(client, w.sub, w.project, body, key)
    again = bind(client, w.sub, w.project, body, key)
    assert again.status_code == 201
    assert again.json() == first.json() and again.headers["ETag"] == first.headers["ETag"]
    assert rows(db_engine) == 1 and rows(db_engine, "audit_records", "action='model.bind'") == 1
    other = bind(client, w.sub, w.project, {**body, "displayName": "Other"}, key)
    assert other.status_code == 409 and other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_replay_survives_device_revocation(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    body, key = w.body(), str(uuid.uuid4())
    first = bind(client, w.sub, w.project, body, key)
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE devices SET status = 'REVOKED', credential_hash = NULL, "
                "credential_expires_at = NULL, revoked_at = now()"
            )
        )
    assert bind(client, w.sub, w.project, body, key).json() == first.json()


def test_missing_key_is_rejected(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    resp = bind(client, w.sub, w.project, w.body(), headers=token(w.sub))
    assert resp.status_code == 400 and resp.json()["code"] == "VALIDATION_FAILED"
    assert rows(db_engine) == 0


def test_same_name_different_key_does_not_merge(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    a = bind(client, w.sub, w.project, w.body())
    b = bind(client, w.sub, w.project, w.body())
    assert (a.status_code, b.status_code) == (201, 201)
    assert a.json()["id"] != b.json()["id"] and rows(db_engine) == 2


def test_duplicate_same_project(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    body = w.body()
    first = bind(client, w.sub, w.project, body)
    resp = bind(client, w.sub, w.project, body)
    conforms(client, resp)
    assert resp.status_code == 409 and resp.json()["code"] == "MODEL_ALREADY_BOUND"
    assert resp.json()["details"] == {"modelId": first.json()["id"]}
    assert body["documentKey"] not in resp.text
    assert rows(db_engine, "audit_records", "action='model.bind'") == 1


def test_duplicate_other_project_and_other_tenant(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    second = project(db_engine, w.tenant)
    member(db_engine, w.tenant, second, w.user, "PROJECT_MANAGER")
    body = w.body()
    assert bind(client, w.sub, w.project, body).status_code == 201
    resp = bind(client, w.sub, second, body)
    conforms(client, resp)
    assert resp.status_code == 409 and resp.json()["code"] == "MODEL_BOUND_ELSEWHERE"
    assert "details" not in resp.json()
    # Another tenant's binding of the same identity does not conflict.
    other_tenant = tenant(db_engine)
    foreign_user, _ = user(db_engine, other_tenant)
    foreign_project = project(db_engine, other_tenant)
    foreign_device = _stored(db_engine, _device(other_tenant, foreign_user))
    fresh = w.body()
    with SqlUnitOfWork(db_engine) as uow:
        uow.model_bindings.insert(
            ModelBindingRow(
                id=uuid.uuid4(),
                tenant_id=other_tenant,
                project_id=foreign_project,
                document_key=fresh["documentKey"],
                identity_kind="CENTRAL",
                lineage_id=uuid.uuid4(),
                display_name="x",
                discipline=None,
                state="CLOSED",
                revision=1,
                bound_by_user_id=foreign_user,
                bound_by_device_id=foreign_device,
                created_at=NOW,
            )
        )
    resp = bind(client, w.sub, w.project, fresh)
    assert resp.status_code == 201, resp.text
    assert rows(db_engine) == 3


@pytest.mark.parametrize(
    ("extra", "code"),
    [
        ({"identityKind": "SESSION_ONLY"}, "SESSION_ONLY_NOT_SHARED"),
        ({"lineageDecisionId": str(uuid.uuid4())}, "LINEAGE_REVIEW_UNAVAILABLE"),
        ({"documentKey": "k" * 513}, "VALIDATION_FAILED"),
        ({"displayName": "n" * 256}, "VALIDATION_FAILED"),
        ({"discipline": "d" * 65}, "VALIDATION_FAILED"),
        ({"discipline": ""}, "VALIDATION_FAILED"),
    ],
)
def test_validation_422(client: TestClient, db_engine: Engine, extra: Any, code: str) -> None:
    w = World(db_engine)
    resp = bind(client, w.sub, w.project, w.body(**extra))
    conforms(client, resp)
    assert resp.status_code == 422 and resp.json()["code"] == code
    assert rows(db_engine) == 0 and rows(db_engine, "audit_records", "action='model.bind'") == 0


def test_session_only_wins_over_invalid_device(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    body = w.body(identityKind="SESSION_ONLY", deviceSessionId=str(uuid.uuid4()))
    assert bind(client, w.sub, w.project, body).json()["code"] == "SESSION_ONLY_NOT_SHARED"


def test_boundary_lengths_accepted(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    body = w.body(documentKey="k" * 512, displayName="n" * 255, discipline="d" * 64)
    assert bind(client, w.sub, w.project, body).status_code == 201


def test_invalid_devices_give_identical_errors(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    other_user, _ = user(db_engine, w.tenant)
    other_tenant = tenant(db_engine)
    foreign_user, _ = user(db_engine, other_tenant)
    cases = {
        "unknown": uuid.uuid4(),
        "other_user": _stored(db_engine, _device(w.tenant, other_user)),
        "other_tenant": _stored(db_engine, _device(other_tenant, foreign_user)),
        "revoked": _stored(db_engine, _revoked(w.tenant, w.user)),
        "expired": w.new_device(credential_expires_at=NOW - timedelta(seconds=1)),
    }
    bodies = []
    for device in cases.values():
        resp = bind(client, w.sub, w.project, w.body(deviceSessionId=str(device)))
        conforms(client, resp)
        assert resp.status_code == 422 and resp.json()["code"] == "DEVICE_SESSION_INVALID"
        assert "details" not in resp.json()
        bodies.append({k: v for k, v in resp.json().items() if k != "correlationId"})
    assert all(b == bodies[0] for b in bodies)
    assert rows(db_engine) == 0


def _stored(engine: Engine, row: Any) -> uuid.UUID:
    _store(engine, row)
    device_id: uuid.UUID = row.device_id
    return device_id


def test_authorization(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    reader, reader_sub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.project, reader, "VIEWER")
    resp = bind(client, reader_sub, w.project, w.body())
    assert resp.status_code == 403
    archived = project(db_engine, w.tenant, archived=True)
    member(db_engine, w.tenant, archived, w.user, "PROJECT_MANAGER")
    resp = bind(client, w.sub, archived, w.body())
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"
    foreign = World(db_engine)
    assert bind(client, w.sub, foreign.project, w.body()).status_code == 404
    assert bind(client, w.sub, uuid.uuid4(), w.body()).status_code == 404
    assert bind(client, w.sub, w.project, w.body(), headers={}).status_code == 401
    assert rows(db_engine) == 0

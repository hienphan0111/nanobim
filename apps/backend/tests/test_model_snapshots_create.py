"""createModelSnapshot and getModelSnapshot on real PostgreSQL."""

from __future__ import annotations

import copy
import logging
import uuid
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.domain import capabilities as caps
from nanobim_backend.domain.model_snapshots import compute_scope_hash
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.leak_scan import columns_containing, log_text, response_text
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token, user
from tests.test_viewpoints_create import World as BaseWorld

DOC_KEY = "synthetic:host-01"


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


class World(BaseWorld):
    def __init__(self, engine: Engine) -> None:
        super().__init__(engine)
        self.keys: dict[uuid.UUID, str] = {}

    def binding_with_key(self, pid: uuid.UUID | None = None) -> uuid.UUID:
        bid = self.binding(pid)
        self.keys[bid] = f"{DOC_KEY}:{uuid.uuid4()}"
        with self.engine.begin() as conn:
            conn.execute(
                text("UPDATE model_bindings SET document_key = :k WHERE id = :i"),
                {"k": self.keys[bid], "i": bid},
            )
        return bid

    def snap_body(self, binding: uuid.UUID, **extra: Any) -> dict[str, Any]:
        fields = ["builtin:ALL_MODEL_MARK", "shared:b"]
        refs = ["ref-b", "ref-a"]
        return {
            "context": {
                "bindingId": str(binding),
                "sessionId": str(uuid.uuid4()),
                "documentKey": self.keys.get(binding, DOC_KEY),
                "epoch": 1,
                "revitBuild": "2025-fixture",
            },
            "scope": {
                "kind": "EXPLICIT_IDS",
                "elementRefs": refs,
                "includeLinks": False,
                "scopeHash": compute_scope_hash("EXPLICIT_IDS", refs, None, False, fields),
            },
            "fields": fields,
            "state": "COMPLETE",
            "epochStart": 1,
            "epochEnd": 1,
            "coverage": {"expected": 2, "read": 2, "unsupported": 0, "failed": 0},
            "elementCount": 2,
            "pageCount": 1,
            **extra,
        }


def post(
    client: TestClient, pid: uuid.UUID, sub: str, payload: Any, key: str | None = None
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/projects/{pid}/model-snapshots",
        json=payload,
        headers={**token(sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def get(client: TestClient, pid: uuid.UUID, sub: str, sid: str) -> httpx.Response:
    resp: httpx.Response = client.get(
        f"/v2/projects/{pid}/model-snapshots/{sid}", headers=token(sub)
    )
    return resp


def count(engine: Engine, sql: str, **params: Any) -> int:
    with engine.begin() as conn:
        return int(conn.execute(text(sql), params).scalar_one())


def rows(engine: Engine) -> int:
    return count(engine, "SELECT count(*) FROM model_snapshots")


def assert_422(resp: httpx.Response, path: str) -> None:
    assert resp.status_code == 422, resp.text
    err = resp.json()
    assert err["code"] == "VALIDATION_FAILED"
    assert [f["path"] for f in err["fieldErrors"]] == [path]


def test_create_returns_receiving_snapshot_and_audits(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(db_engine)
    b = w.binding_with_key()
    resp = post(client, w.pid, w.sub, w.snap_body(b))
    assert resp.status_code == 201, resp.text
    conforms(client, "createModelSnapshot", resp)
    snap = resp.json()
    assert snap["state"] == "RECEIVING"
    assert snap["contentSha256"] is None and snap["completedAt"] is None
    assert snap["receivedPages"] == 0 and snap["createdBy"] == str(w.uid)
    assert snap["bindingId"] == str(b) and snap["documentKey"] == w.keys[b]
    with db_engine.begin() as conn:
        declared: str = conn.execute(
            text("SELECT declared_state FROM model_snapshots")
        ).scalar_one()
        audit: str = conn.execute(
            text("SELECT reason FROM audit_records WHERE action = 'model_snapshot.created'")
        ).scalar_one()
    assert declared == "COMPLETE"
    assert "scopeHash=" + snap["scopeHash"] in audit


def test_reordered_fields_with_correct_hash_accepted(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    b = w.binding_with_key()
    payload = w.snap_body(b)
    payload["fields"] = ["shared:b", "builtin:ALL_MODEL_MARK", "shared:b"]
    payload["scope"]["elementRefs"] = ["ref-a", "ref-b", "ref-a"]
    assert post(client, w.pid, w.sub, payload).status_code == 201


def test_altered_scope_hash_rejected(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    payload = w.snap_body(w.binding_with_key())
    payload["scope"]["scopeHash"] = "0" * 64
    assert_422(post(client, w.pid, w.sub, payload), "/body/scope/scopeHash")
    other = w.snap_body(w.binding_with_key())
    other["fields"] = ["builtin:ALL_MODEL_MARK", "shared:c"]
    assert_422(post(client, w.pid, w.sub, other), "/body/scope/scopeHash")
    assert rows(db_engine) == 0


def test_binding_of_other_project_or_other_document_key_rejected(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(db_engine)
    foreign_pid = project(db_engine, w.tenant)
    foreign = w.binding_with_key(foreign_pid)
    assert_422(post(client, w.pid, w.sub, w.snap_body(foreign)), "/body/context")
    own = w.binding_with_key()
    payload = w.snap_body(own)
    payload["context"]["documentKey"] = "another-key"
    assert_422(post(client, w.pid, w.sub, payload), "/body/context")
    assert_422(post(client, w.pid, w.sub, w.snap_body(uuid.uuid4())), "/body/context")
    assert rows(db_engine) == 0


def test_epoch_end_before_start_rejected(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    payload = w.snap_body(w.binding_with_key(), epochStart=5, epochEnd=4)
    assert_422(post(client, w.pid, w.sub, payload), "/body/epochEnd")
    assert rows(db_engine) == 0


def test_schema_invalid_body_is_422(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    payload = w.snap_body(w.binding_with_key())
    del payload["fields"]
    resp = post(client, w.pid, w.sub, payload)
    assert resp.status_code == 422 and resp.json()["code"] == "VALIDATION_FAILED"


def test_authorization(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    w = World(db_engine)
    payload = w.snap_body(w.binding_with_key())
    _, stranger = user(db_engine, w.tenant)
    assert post(client, w.pid, stranger, payload).status_code == 404
    pid = project(db_engine, w.tenant)
    uid, sub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, pid, uid, "VIEWER")
    # Every shipped role holds model.read, so drop it from VIEWER to exercise the 403 path.
    monkeypatch.setattr(
        caps,
        "ROLE_CAPABILITIES",
        {**caps.ROLE_CAPABILITIES, "VIEWER": frozenset({caps.PROJECT_READ})},
    )
    assert post(client, pid, sub, payload).status_code == 403
    assert get(client, pid, sub, str(uuid.uuid4())).status_code == 403
    assert rows(db_engine) == 0


def test_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    payload = w.snap_body(w.binding_with_key())
    key = str(uuid.uuid4())
    first = post(client, w.pid, w.sub, payload, key)
    again = post(client, w.pid, w.sub, payload, key)
    assert first.status_code == again.status_code == 201
    assert again.json() == first.json()
    assert rows(db_engine) == 1
    changed = copy.deepcopy(payload)
    changed["elementCount"] = 3
    conflict = post(client, w.pid, w.sub, changed, key)
    assert conflict.status_code == 409 and conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert rows(db_engine) == 1


def test_missing_idempotency_key(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    resp = client.post(
        f"/v2/projects/{w.pid}/model-snapshots",
        json=w.snap_body(w.binding_with_key()),
        headers=token(w.sub),
    )
    assert resp.status_code == 400 and resp.json()["code"] == "VALIDATION_FAILED"
    assert rows(db_engine) == 0


def test_get_own_and_foreign_snapshot(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    created = post(client, w.pid, w.sub, w.snap_body(w.binding_with_key())).json()
    resp = get(client, w.pid, w.sub, created["id"])
    assert resp.status_code == 200, resp.text
    conforms(client, "getModelSnapshot", resp)
    assert resp.json() == created
    other = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other, w.uid, "PROJECT_MANAGER")
    assert get(client, other, w.sub, created["id"]).status_code == 404
    assert get(client, w.pid, w.sub, str(uuid.uuid4())).status_code == 404
    assert get(client, w.pid, w.sub, "not-a-uuid").status_code == 404


def test_get_is_allowed_on_archived_project(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    created = post(client, w.pid, w.sub, w.snap_body(w.binding_with_key())).json()
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": w.pid})
    resp = get(client, w.pid, w.sub, created["id"])
    assert resp.status_code == 200, resp.text
    assert resp.json() == created
    archived = post(client, w.pid, w.sub, w.snap_body(w.binding_with_key()))
    assert archived.status_code == 409 and archived.json()["code"] == "PROJECT_ARCHIVED"


def test_received_pages_counts_stored_pages(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    created = post(client, w.pid, w.sub, w.snap_body(w.binding_with_key())).json()
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO model_snapshot_pages (tenant_id, project_id, snapshot_id, "
                "page_index, elements, element_count, body_sha256) "
                "VALUES (:t, :p, :s, 0, '[]', 0, :h)"
            ),
            {"t": w.tenant, "p": w.pid, "s": created["id"], "h": "a" * 64},
        )
    assert get(client, w.pid, w.sub, created["id"]).json()["receivedPages"] == 1


def test_element_refs_stay_out_of_audit_and_logs(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    w = World(db_engine)
    sentinel = "sentinel-ref-" + uuid.uuid4().hex
    payload = w.snap_body(w.binding_with_key())
    payload["scope"]["elementRefs"] = [sentinel]
    payload["scope"]["scopeHash"] = compute_scope_hash(
        "EXPLICIT_IDS", [sentinel], None, False, payload["fields"]
    )
    resp = post(client, w.pid, w.sub, payload)
    assert resp.status_code == 201, resp.text
    assert sentinel not in log_text(caplog.records)
    found = {(t, c) for t, c, _ in columns_containing(db_engine, [sentinel])}
    assert ("audit_records", "reason") not in found
    assert found <= {
        ("model_snapshots", "scope"),
        ("idempotency_records", "response_body"),
    }
    assert sentinel in response_text(resp)


@pytest.mark.parametrize("field", ["epochStart", "epochEnd"])
def test_epoch_bigint_boundary(client: TestClient, db_engine: Engine, field: str) -> None:
    w = World(db_engine)
    top = 2**63 - 1
    ok = w.snap_body(w.binding_with_key(), epochStart=top, epochEnd=top)
    assert post(client, w.pid, w.sub, ok).status_code == 201
    before = rows(db_engine)
    over = w.snap_body(w.binding_with_key(), epochStart=2**63, epochEnd=2**63)
    if field == "epochEnd":
        over["epochStart"] = top
    assert_422(post(client, w.pid, w.sub, over), f"/body/{field}")
    assert rows(db_engine) == before


def test_lock_order_is_project_binding_membership_user(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []

    def spy(cls: type, name: str, label: str) -> None:
        orig = getattr(cls, name)

        def wrapper(*a: Any, **k: Any) -> Any:
            calls.append(label)
            return orig(*a, **k)

        monkeypatch.setattr(cls, name, wrapper)

    uow = SqlUnitOfWork(db_engine)
    with uow:
        repos = [
            (type(uow.projects), "lock_shared", "project"),
            (type(uow.model_bindings), "get", "binding"),
            (type(uow.scopes), "lock_membership", "membership"),
            (type(uow.scopes), "lock_active_user", "user"),
            (type(uow.scopes), "lock_project_membership", "WRONG"),
        ]
    for cls, name, label in repos:
        spy(cls, name, label)
    w = World(db_engine)
    assert post(client, w.pid, w.sub, w.snap_body(w.binding_with_key())).status_code == 201
    assert calls == ["project", "binding", "membership", "user"]

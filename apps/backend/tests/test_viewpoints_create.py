"""createViewpoint on real PostgreSQL."""

from __future__ import annotations

import logging
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.documents import create_document
from nanobim_backend.app.ports import ModelBindingRow, SourceRevisionRow
from nanobim_backend.app.references import create_reference
from nanobim_backend.app.viewpoints import create_viewpoint
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sources_repo import SqlSourcesRepository
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_connection_test import lock_timeout_engine, wait_blocked_by
from tests.test_sources_repo import SHA, T0, _asset, _intent, _revision


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


class World:
    def __init__(self, engine: Engine, role: str = "REVIEWER") -> None:
        self.engine = engine
        self.tenant = tenant(engine)
        self.uid, self.sub = user(engine, self.tenant)
        self.pid = project(engine, self.tenant)
        member(engine, self.tenant, self.pid, self.uid, role)

    def revision(
        self,
        pid: uuid.UUID | None = None,
        purpose: str = "ISSUE_EVIDENCE",
        mime: str = "image/png",
        state: str = "QUARANTINED",
        sha: str = SHA,
    ) -> uuid.UUID:
        intent = replace(
            _intent(self.tenant, pid or self.pid, self.uid, sha256=sha),
            purpose=purpose,
            mime_type=mime,
        )
        asset = _asset(intent, intent.id)
        rev = replace(_revision(intent, asset.id), state=state)
        with SqlUnitOfWork(self.engine) as uow:
            uow.sources.insert_intent(intent)
            uow.sources.insert_asset_with_revision(asset, rev)
        return rev.id

    def binding(self, pid: uuid.UUID | None = None) -> uuid.UUID:
        did = uuid.uuid4()
        with self.engine.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO devices (device_id, tenant_id, user_id, status, adapter_lanes, "
                    "credential_hash, credential_expires_at, enrolled_at, last_seen) VALUES "
                    "(:d, :t, :u, 'ACTIVE', '{}', :h, now() + interval '1 day', now(), now())"
                ),
                {"d": did, "t": self.tenant, "u": self.uid, "h": uuid.uuid4().bytes},
            )
        row = ModelBindingRow(
            id=uuid.uuid4(),
            tenant_id=self.tenant,
            project_id=pid or self.pid,
            document_key=f"key-{uuid.uuid4()}",
            identity_kind="CENTRAL",
            lineage_id=uuid.uuid4(),
            display_name="Tower",
            discipline=None,
            state="CLOSED",
            revision=1,
            bound_by_user_id=self.uid,
            bound_by_device_id=did,
            created_at=T0,
        )
        with SqlUnitOfWork(self.engine) as uow:
            uow.model_bindings.insert(row)
        return row.id

    def body(self, revision: uuid.UUID, binding: uuid.UUID, **extra: Any) -> dict[str, Any]:
        return {
            "imageRevisionId": str(revision),
            "imageSha256": SHA,
            "capturedAt": "2026-10-14T10:00:00Z",
            "sourceKind": "REVIT_CAPTURE",
            "target": {
                "context": {
                    "bindingId": str(binding),
                    "sessionId": str(uuid.uuid4()),
                    "documentKey": "synthetic:host-01",
                    "epoch": 12,
                    "revitBuild": "2025-reference-fixture",
                },
                "viewUniqueId": "view-fixture-01",
                "elementUniqueIds": ["element-fixture-01"],
            },
            **extra,
        }


def post(
    client: TestClient, pid: uuid.UUID, sub: str, payload: Any, key: str | None = None
) -> httpx.Response:
    headers = token(sub)
    if key != "":
        headers["Idempotency-Key"] = key or str(uuid.uuid4())
    resp: httpx.Response = client.post(
        f"/v2/projects/{pid}/viewpoints", json=payload, headers=headers
    )
    return resp


def count(engine: Engine, sql: str, **params: Any) -> int:
    with engine.begin() as conn:
        return int(conn.execute(text(sql), params).scalar_one())


def test_creates_viewpoint_and_audit(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    rev, binding = w.revision(), w.binding()
    payload = w.body(rev, binding)
    resp = post(client, w.pid, w.sub, payload)
    assert resp.status_code == 201, resp.text
    conforms(client, "createViewpoint", resp)
    vp = resp.json()
    assert vp["imageRevisionId"] == str(rev) and vp["target"] == payload["target"]
    with db_engine.begin() as conn:
        row = conn.execute(
            text("SELECT binding_id, created_by, target FROM viewpoints WHERE id = :i"),
            {"i": vp["id"]},
        ).one()
        audit = conn.execute(
            text("SELECT actor_id, reason, entity_id FROM audit_records WHERE action = :a"),
            {"a": "viewpoint.created"},
        ).one()
    assert row.binding_id == binding and row.created_by == w.uid and row.target == payload["target"]
    assert str(audit.entity_id) == vp["id"] and audit.actor_id == w.uid
    assert str(rev) in audit.reason and str(binding) in audit.reason
    assert "view-fixture-01" not in audit.reason and "http" not in audit.reason


@pytest.mark.parametrize("state", ["QUARANTINED", "PROCESSING", "READY"])
def test_accepts_non_rejected_states(client: TestClient, db_engine: Engine, state: str) -> None:
    w = World(db_engine)
    resp = post(client, w.pid, w.sub, w.body(w.revision(state=state), w.binding()))
    assert resp.status_code == 201, resp.text


def test_schema_error_wins_over_everything(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    payload = w.body(uuid.uuid4(), uuid.uuid4(), imageSha256="nope")
    resp = post(client, w.pid, w.sub, payload)
    assert resp.status_code == 422
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert any("imageSha256" in str(e) for e in resp.json()["fieldErrors"])


def test_image_error_wins_over_binding_error(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    resp = post(client, w.pid, w.sub, w.body(uuid.uuid4(), uuid.uuid4()))
    assert resp.status_code == 422
    assert resp.json()["code"] == "VIEWPOINT_IMAGE_INVALID"
    assert resp.json()["fieldErrors"][0]["path"] == "/body/imageRevisionId"


@pytest.mark.parametrize(
    "kwargs",
    [
        {"state": "REJECTED"},
        {"purpose": "SOURCE_DOCUMENT", "mime": "application/pdf"},
        {"purpose": "PROJECT_REFERENCE"},
        {"mime": "image/jpeg"},
    ],
)
def test_refuses_bad_revisions(client: TestClient, db_engine: Engine, kwargs: Any) -> None:
    w = World(db_engine)
    resp = post(client, w.pid, w.sub, w.body(w.revision(**kwargs), w.binding()))
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "VIEWPOINT_IMAGE_INVALID"
    assert resp.json()["fieldErrors"][0]["path"] == "/body/imageRevisionId"
    assert count(db_engine, "SELECT count(*) FROM viewpoints") == 0


def test_refuses_wrong_sha(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    payload = w.body(w.revision(), w.binding(), imageSha256="c" * 64)
    resp = post(client, w.pid, w.sub, payload)
    assert resp.status_code == 422
    assert resp.json()["code"] == "VIEWPOINT_IMAGE_INVALID"
    assert resp.json()["fieldErrors"][0]["path"] == "/body/imageSha256"


def test_refuses_other_projects_revision_and_binding(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    other = project(db_engine, w.tenant)
    resp = post(client, w.pid, w.sub, w.body(w.revision(pid=other), w.binding()))
    assert resp.json()["code"] == "VIEWPOINT_IMAGE_INVALID"
    for binding in (w.binding(pid=other), uuid.uuid4()):
        resp = post(client, w.pid, w.sub, w.body(w.revision(), binding))
        assert resp.status_code == 422
        assert resp.json()["code"] == "VIEWPOINT_BINDING_INVALID"
        assert resp.json()["fieldErrors"][0]["path"] == "/body/target/context/bindingId"


def test_idempotent_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    payload = w.body(w.revision(), w.binding())
    key = str(uuid.uuid4())
    first = post(client, w.pid, w.sub, payload, key)
    second = post(client, w.pid, w.sub, payload, key)
    assert first.status_code == second.status_code == 201
    assert first.json() == second.json()
    assert count(db_engine, "SELECT count(*) FROM viewpoints") == 1
    assert (
        count(db_engine, "SELECT count(*) FROM audit_records WHERE action='viewpoint.created'") == 1
    )
    assert count(db_engine, "SELECT count(*) FROM events WHERE project_id = :p", p=w.pid) == 0
    changed = {**payload, "capturedAt": "2026-10-14T10:00:01Z"}
    assert post(client, w.pid, w.sub, changed, key).status_code == 409


def test_missing_idempotency_key(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    resp = post(client, w.pid, w.sub, w.body(w.revision(), w.binding()), key="")
    assert resp.status_code in (400, 422)


def test_authorization(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine, role="VIEWER")
    payload = w.body(w.revision(), w.binding())
    assert post(client, w.pid, w.sub, payload).status_code == 403
    _, stranger = user(db_engine, w.tenant)
    assert post(client, w.pid, stranger, payload).status_code in (403, 404)
    archived = project(db_engine, w.tenant, archived=True)
    member(db_engine, w.tenant, archived, w.uid, "PROJECT_MANAGER")
    assert post(client, archived, w.sub, payload).status_code == 409
    assert count(db_engine, "SELECT count(*) FROM viewpoints") == 0


def test_no_url_or_target_in_logs(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    w = World(db_engine)
    payload = w.body(w.revision(), w.binding())
    with caplog.at_level(logging.DEBUG):
        assert post(client, w.pid, w.sub, payload).status_code == 201
    logged = "\n".join(r.getMessage() for r in caplog.records)
    assert "view-fixture-01" not in logged and "element-fixture-01" not in logged
    assert "X-Amz" not in logged and "synthetic:host-01" not in logged


def test_created_at_is_recent(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    resp = post(client, w.pid, w.sub, w.body(w.revision(), w.binding()))
    with db_engine.begin() as conn:
        created: datetime = conn.execute(
            text("SELECT created_at FROM viewpoints WHERE id = :i"), {"i": resp.json()["id"]}
        ).scalar_one()
    assert abs((datetime.now(UTC) - created).total_seconds()) < 60


@pytest.mark.parametrize(
    "captured_at",
    ["2026-10-14t10:00:00z", "2026-10-14T10:00:00+00:00", "2026-10-14T11:00:00+01:00"],
)
def test_captured_at_is_returned_in_utc(
    client: TestClient, db_engine: Engine, captured_at: str
) -> None:
    w = World(db_engine)
    payload = w.body(w.revision(), w.binding())
    payload["capturedAt"] = captured_at
    resp = post(client, w.pid, w.sub, payload)
    assert resp.status_code == 201, resp.text
    assert resp.json()["capturedAt"] == "2026-10-14T10:00:00.000000Z"
    got = client.get(f"/v2/projects/{w.pid}/viewpoints/{resp.json()['id']}", headers=token(w.sub))
    assert got.status_code == 200 and got.json() == resp.json()


@pytest.mark.parametrize("final", ["REJECTED", "READY"])
def test_scan_and_create_do_not_deadlock(
    env: dict[str, str], db_engine: Engine, final: str
) -> None:
    w = World(db_engine)
    rev, binding = w.revision(state="PROCESSING"), w.binding()
    blocked = lock_timeout_engine(db_engine)
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(blocked))
    app.state.clock = lambda: NOW
    outcome: list[httpx.Response] = []

    def run() -> None:
        outcome.append(post(TestClient(app), w.pid, w.sub, w.body(rev, binding)))

    with db_engine.connect() as scan:
        scan_pid = int(scan.execute(text("SELECT pg_backend_pid()")).scalar_one())
        scan.execute(text("SELECT 1 FROM source_revisions WHERE id = :r FOR UPDATE"), {"r": rev})
        thread = threading.Thread(target=run)
        thread.start()
        wait_blocked_by(db_engine, scan_pid)
        # The scan's audit insert needs KEY SHARE on the project while the create waits.
        scan.execute(text("SELECT 1 FROM projects WHERE id = :p FOR KEY SHARE"), {"p": w.pid})
        scan.execute(
            text("UPDATE source_revisions SET state = :s WHERE id = :r"), {"s": final, "r": rev}
        )
        scan.commit()
        thread.join(timeout=30)
    assert not thread.is_alive() and len(outcome) == 1
    resp = outcome[0]
    if final == "REJECTED":
        assert resp.status_code == 422 and resp.json()["code"] == "VIEWPOINT_IMAGE_INVALID"
    else:
        assert resp.status_code == 201, resp.text


@pytest.mark.parametrize("other", ["reference", "document"])
@pytest.mark.parametrize("viewpoint_first", [True, False])
def test_create_viewpoint_does_not_deadlock_with_reference_or_document(
    db_engine: Engine, monkeypatch: pytest.MonkeyPatch, other: str, viewpoint_first: bool
) -> None:
    w = World(db_engine)
    rev, binding = w.revision(state="READY"), w.binding()
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE source_revisions SET detected_type = 'application/pdf' WHERE id = :r"),
            {"r": rev},
        )
    blocked = lock_timeout_engine(db_engine)
    scope = ProjectScope(w.tenant, w.pid, w.uid, frozenset())
    reached_revision = threading.Event()
    release = threading.Event()
    first_pid: list[int] = []
    second_pid: list[int] = []
    original_share = SqlSourcesRepository.lock_source_revision_for_share
    original_update = SqlSourcesRepository.lock_source_revision

    def checkpoint(repo: SqlSourcesRepository) -> None:
        pid = int(repo._session.execute(text("SELECT pg_backend_pid()")).scalar_one())
        if pid == first_pid[0]:
            # Pause the real use case after its project lock, before its revision lock.
            reached_revision.set()
            assert release.wait(10), "first transaction was not released"

    def share(
        repo: SqlSourcesRepository, tenant: uuid.UUID, project: uuid.UUID, revision: uuid.UUID
    ) -> SourceRevisionRow | None:
        checkpoint(repo)
        return original_share(repo, tenant, project, revision)

    def update(
        repo: SqlSourcesRepository, tenant: uuid.UUID, project: uuid.UUID, revision: uuid.UUID
    ) -> SourceRevisionRow | None:
        checkpoint(repo)
        return original_update(repo, tenant, project, revision)

    monkeypatch.setattr(SqlSourcesRepository, "lock_source_revision_for_share", share)
    monkeypatch.setattr(SqlSourcesRepository, "lock_source_revision", update)

    def run(kind: str, pids: list[int]) -> None:
        with SqlUnitOfWork(blocked) as uow:
            pids.append(int(uow.session.execute(text("SELECT pg_backend_pid()")).scalar_one()))
            correlation = uuid.uuid4()
            common = {"sourceRevisionId": str(rev), "code": "C-1", "ownerId": str(w.uid)}
            if kind == "viewpoint":
                create_viewpoint(uow, scope, w.body(rev, binding), correlation)
            elif kind == "reference":
                create_reference(
                    uow, scope, {**common, "title": "Standard", "category": "standard"}, correlation
                )
            else:
                create_document(
                    uow,
                    scope,
                    {**common, "name": "Plan", "kind": "PDF", "calcRunId": None},
                    correlation,
                )

    order = ("viewpoint", other) if viewpoint_first else (other, "viewpoint")
    try:
        with ThreadPoolExecutor(2) as pool:
            first = pool.submit(run, order[0], first_pid)
            try:
                assert reached_revision.wait(10), "first use case never reached its revision lock"
                second = pool.submit(run, order[1], second_pid)
                assert wait_blocked_by(db_engine, first_pid[0]) == second_pid
            finally:
                release.set()
            first.result(timeout=15)
            second.result(timeout=15)
    finally:
        blocked.dispose()
    assert count(db_engine, "SELECT count(*) FROM viewpoints") == 1
    assert (
        count(
            db_engine, "SELECT count(*) FROM audit_records WHERE action = :a", a=f"{other}.created"
        )
        == 1
    )


@pytest.mark.parametrize(
    "captured_at",
    [
        "0001-01-01T00:00:00+01:00",
        "9999-12-31T23:59:59-01:00",
    ],
)
def test_captured_at_outside_utc_range_is_a_field_error(
    client: TestClient, db_engine: Engine, captured_at: str
) -> None:
    w = World(db_engine)
    payload = w.body(w.revision(), w.binding(), capturedAt=captured_at)
    resp = post(client, w.pid, w.sub, payload)
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert resp.json()["fieldErrors"][0]["path"] == "/body/capturedAt"
    assert count(db_engine, "SELECT count(*) FROM viewpoints") == 0
    assert count(db_engine, "SELECT count(*) FROM audit_records") == 0

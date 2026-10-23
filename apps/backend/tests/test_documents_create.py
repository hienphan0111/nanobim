"""createDocument on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_documents_repo import _source
from tests.test_sources_repo import World

PDF = "application/pdf"


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def setup(engine: Engine, role: str = "ENGINEER") -> tuple[World, str]:
    w = World(engine)
    w.tenant = tenant(engine)
    w.user, sub = user(engine, w.tenant)
    w.project = project(engine, w.tenant)
    member(engine, w.tenant, w.project, w.user, role)
    return w, sub


def source(
    w: World,
    state: str = "READY",
    detected: str | None = PDF,
    project_id: uuid.UUID | None = None,
    pages: int = 3,
) -> uuid.UUID:
    src = _source(w, project_id, {"pages": [{"index": n} for n in range(pages)]})
    with w.engine.begin() as conn:
        conn.execute(
            text("UPDATE source_revisions SET state = :s, detected_type = :d WHERE id = :i"),
            {"s": state, "d": detected, "i": src.id},
        )
    return src.id


def body(w: World, src: uuid.UUID, **extra: Any) -> dict[str, Any]:
    return {
        "code": "D-1",
        "name": "Plan",
        "kind": "PDF",
        "sourceRevisionId": str(src),
        "calcRunId": None,
        "ownerId": str(w.user),
        **extra,
    }


def post(
    client: TestClient, pid: uuid.UUID, sub: str, payload: Any, key: str | None = None
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/projects/{pid}/documents",
        json=payload,
        headers={**token(sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def rows(engine: Engine) -> tuple[int, int]:
    with engine.begin() as conn:
        docs: Any = conn.execute(text("SELECT count(*) FROM design_documents")).scalar_one()
        audits: Any = conn.execute(
            text("SELECT count(*) FROM audit_records WHERE action = 'document.created'")
        ).scalar_one()
    return int(docs), int(audits)


def test_creates_a_document_from_a_ready_pdf(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = source(w, pages=4)
    resp = post(client, w.project, sub, body(w, src))
    conforms(client, "createDocument", resp)
    assert resp.status_code == 201, resp.text
    doc = resp.json()
    assert (doc["state"], doc["revision"], doc["pageCount"]) == ("READY", 1, 4)
    assert doc["sourceRevisionId"] == str(src)
    assert resp.headers["ETag"] == make_etag("document", doc["id"], 1)
    assert rows(db_engine) == (1, 1)
    with db_engine.begin() as conn:
        label, current = conn.execute(
            text(
                "SELECT r.revision_label, d.current_revision_id = r.id "
                "FROM design_documents d JOIN document_revisions r ON r.document_id = d.id"
            )
        ).one()
        assert (label, current) == ("1", True)
    got = client.get(f"/v2/projects/{w.project}/documents/{doc['id']}", headers=token(sub))
    assert got.json() == doc
    assert got.headers["ETag"] == resp.headers["ETag"]


def test_same_source_may_back_several_documents(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    assert post(client, w.project, sub, body(w, src, code="A")).status_code == 201
    assert post(client, w.project, sub, body(w, src, code="B")).status_code == 201


def test_concurrent_creates_with_one_code_yield_one_winner(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    barrier = Barrier(2)

    def attempt() -> httpx.Response:
        barrier.wait()
        return post(client, w.project, sub, body(w, src))

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: attempt(), range(2)))
    statuses = sorted(r.status_code for r in results)
    assert statuses == [201, 409]
    loser = next(r for r in results if r.status_code == 409)
    assert loser.json()["code"] == "DOCUMENT_CODE_CONFLICT"
    assert rows(db_engine) == (1, 1)


def error_path(resp: httpx.Response) -> str | None:
    errors = resp.json().get("errors") or resp.json().get("fieldErrors") or []
    return None if not errors else str(errors[0]["path"])


def test_source_missing_or_in_another_project(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    other = project(db_engine, w.tenant)
    elsewhere = source(w, project_id=other)
    for src in (uuid.uuid4(), elsewhere):
        resp = post(client, w.project, sub, body(w, src))
        assert resp.status_code == 422
        assert resp.json()["code"] == "SOURCE_NOT_FOUND"
        assert error_path(resp) == "/sourceRevisionId"
    assert rows(db_engine) == (0, 0)


@pytest.mark.parametrize("state", ["QUARANTINED", "PROCESSING", "REJECTED"])
def test_source_not_ready(client: TestClient, db_engine: Engine, state: str) -> None:
    w, sub = setup(db_engine)
    resp = post(client, w.project, sub, body(w, source(w, state=state)))
    assert resp.status_code == 409
    assert resp.json()["code"] == "SOURCE_NOT_READY"
    assert resp.json()["details"] == {"state": state}
    assert rows(db_engine) == (0, 0)


def test_owner_must_be_an_active_writer(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    viewer, _ = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.project, viewer, "VIEWER")
    outsider, _ = user(db_engine, w.tenant)
    for owner in (viewer, outsider, uuid.uuid4()):
        resp = post(client, w.project, sub, body(w, src, ownerId=str(owner)))
        assert resp.status_code == 422
        assert resp.json()["code"] == "OWNER_NOT_ELIGIBLE"
        assert error_path(resp) == "/ownerId"
    assert rows(db_engine) == (0, 0)


def test_calc_run_id_must_be_null(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    resp = post(client, w.project, sub, body(w, source(w), calcRunId=str(uuid.uuid4())))
    assert resp.status_code == 422
    assert resp.json()["code"] == "CALC_RUN_NOT_FOUND"
    assert error_path(resp) == "/calcRunId"
    assert rows(db_engine) == (0, 0)


def test_pdf_kind_needs_a_pdf_source(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    resp = post(client, w.project, sub, body(w, source(w, detected="image/png")))
    assert resp.status_code == 422
    assert resp.json()["code"] == "KIND_SOURCE_MISMATCH"
    assert error_path(resp) == "/kind"
    assert rows(db_engine) == (0, 0)


def test_idempotent_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    key = str(uuid.uuid4())
    first = post(client, w.project, sub, body(w, src), key)
    again = post(client, w.project, sub, body(w, src), key)
    assert (first.status_code, again.status_code) == (201, 201)
    assert again.json() == first.json()
    assert rows(db_engine) == (1, 1)
    other = post(client, w.project, sub, body(w, src, name="Other"), key)
    assert other.status_code == 409
    assert other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_viewer_forbidden_and_non_member_not_found(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine, role="VIEWER")
    src = source(w)
    assert post(client, w.project, sub, body(w, src)).status_code == 403
    _, stranger = user(db_engine, w.tenant)
    assert post(client, w.project, stranger, body(w, src)).status_code == 404
    assert rows(db_engine) == (0, 0)


def test_revoked_membership_is_rechecked_under_the_lock(db_engine: Engine) -> None:
    from nanobim_backend.app.authorization import ProjectScope
    from nanobim_backend.app.documents import create_document
    from nanobim_backend.app.errors import AppError

    w, _ = setup(db_engine)
    src = source(w)
    scope = ProjectScope(w.tenant, w.project, w.user, frozenset({"member.write"}))
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET active = false WHERE user_id = :u"),
            {"u": w.user},
        )
    with pytest.raises(AppError) as err, SqlUnitOfWork(db_engine) as uow:
        create_document(uow, scope, body(w, src), uuid.uuid4())
    assert err.value.status == 404
    assert rows(db_engine) == (0, 0)


# target -> (blocking statement, SQL asserting the committed final state)
_REVOCATIONS = {
    "caller_membership": (
        "UPDATE project_memberships SET active = false WHERE user_id = :caller",
        "SELECT NOT active FROM project_memberships WHERE user_id = :caller",
    ),
    "owner_membership": (
        "UPDATE project_memberships SET active = false WHERE user_id = :owner",
        "SELECT NOT active FROM project_memberships WHERE user_id = :owner",
    ),
    "caller_user": (
        "UPDATE users SET active = false WHERE id = :caller",
        "SELECT NOT active FROM users WHERE id = :caller",
    ),
    "owner_user": (
        "UPDATE users SET active = false WHERE id = :owner",
        "SELECT NOT active FROM users WHERE id = :owner",
    ),
    "archive": (
        "UPDATE projects SET archived_at = now() WHERE id = :project",
        "SELECT archived_at IS NOT NULL FROM projects WHERE id = :project",
    ),
}


@pytest.mark.parametrize("target", list(_REVOCATIONS))
def test_concurrent_revocation_waits_for_the_create_transaction(
    db_engine: Engine, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    """B's direct UPDATE blocks on the locks A took (pg_blocking_pids), until A commits."""
    import threading
    import time

    from nanobim_backend.app import audit as audit_module
    from nanobim_backend.app import documents as documents_app
    from nanobim_backend.app.authorization import ProjectScope

    w, _ = setup(db_engine)
    owner, _ = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.project, owner, "ENGINEER")
    src = source(w)
    scope = ProjectScope(w.tenant, w.project, w.user, frozenset({"member.write"}))
    params = {"caller": w.user, "owner": owner, "project": w.project}
    update_sql, final_sql = _REVOCATIONS[target]

    reached, release = threading.Event(), threading.Event()
    real_audit = audit_module.record_audit

    def paused_audit(*args: Any, **kwargs: Any) -> Any:
        reached.set()
        assert release.wait(30)
        return real_audit(*args, **kwargs)

    monkeypatch.setattr(documents_app, "record_audit", paused_audit)
    creator_pid: list[int] = []

    def create() -> Any:
        with SqlUnitOfWork(db_engine) as uow:
            creator_pid.append(uow.session.execute(text("SELECT pg_backend_pid()")).scalar_one())
            return documents_app.create_document(
                uow, scope, body(w, src, ownerId=str(owner)), uuid.uuid4()
            )

    revoker_pid: list[int] = []

    def revoke() -> None:
        with db_engine.begin() as conn:
            conn.execute(text("SET LOCAL lock_timeout = '20s'"))
            revoker_pid.append(conn.execute(text("SELECT pg_backend_pid()")).scalar_one())
            conn.execute(text(update_sql), params)

    with ThreadPoolExecutor(max_workers=2) as pool:
        creating = pool.submit(create)
        revoking = None
        try:
            assert reached.wait(30)
            revoking = pool.submit(revoke)
            deadline = time.monotonic() + 10
            with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as poll:
                while True:
                    if revoker_pid:
                        blockers: Any = poll.execute(
                            text("SELECT pg_blocking_pids(:p)"), {"p": revoker_pid[0]}
                        ).scalar_one()
                        if creator_pid[0] in blockers:
                            break
                    assert not revoking.done(), "revocation finished without blocking"
                    assert time.monotonic() < deadline, "revocation never blocked on the creator"
        finally:
            release.set()
        created = creating.result(timeout=30)
        assert revoking is not None
        revoking.result(timeout=30)
    assert created is not None
    assert rows(db_engine) == (1, 1)
    with db_engine.connect() as conn:
        assert conn.execute(text(final_sql), params).scalar_one() is True

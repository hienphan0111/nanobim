"""createBasisVersion through a real PostgreSQL."""

from __future__ import annotations

import threading
import uuid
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
from tests.test_connection_test import DEADLINE, lock_timeout_engine, wait_blocked_by
from tests.test_references_create import source
from tests.test_references_repo import _ref, _store
from tests.test_sources_repo import World

SECRET = "Bearer abcdefghijklmnop"


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, resp: httpx.Response, op: str = "createBasisVersion") -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def setup(engine: Engine, role: str = "ENGINEER", archived: bool = False) -> tuple[World, str]:
    w = World(engine)
    w.tenant = tenant(engine)
    w.user, sub = user(engine, w.tenant)
    w.project = project(engine, w.tenant, archived=archived)
    member(engine, w.tenant, w.project, w.user, role)
    return w, sub


_codes = iter(range(10_000))


def active_source(w: World, state: str = "APPROVED_ACTIVE") -> uuid.UUID:
    """A READY source revision backing a reference in ``state``; returns the source id."""
    src = source(w)
    _store(w, _ref(w, src, f"C-{next(_codes)}", state))
    return src


def post(
    client: TestClient, pid: uuid.UUID, sub: str, payload: Any, key: str | None = None
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/projects/{pid}/basis-versions",
        json=payload,
        headers={**token(sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    conforms(client, resp)
    return resp


def payload(*sources: uuid.UUID, **extra: Any) -> dict[str, Any]:
    return {"sourceRevisionIds": [str(s) for s in sources], "effectiveDate": "2026-10-28", **extra}


def counts(engine: Engine) -> tuple[int, int]:
    with engine.begin() as conn:
        basis: Any = conn.execute(text("SELECT count(*) FROM basis_versions")).scalar_one()
        audits: Any = conn.execute(
            text("SELECT count(*) FROM audit_records WHERE action = 'basis.created'")
        ).scalar_one()
    return int(basis), int(audits)


def pointers(resp: httpx.Response) -> list[str]:
    return [e["path"] for e in resp.json()["fieldErrors"]]


def test_creates_in_review_versions_with_increasing_sequence(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    s1, s2 = active_source(w), active_source(w)
    before = counts(db_engine)
    resp = post(client, w.project, sub, payload(s2, s1, assumptions="note"))
    assert resp.status_code == 201, resp.text
    out = resp.json()
    assert (out["state"], out["sequence"], out["revision"]) == ("IN_REVIEW", 1, 1)
    assert out["sourceRevisionIds"] == [str(s2), str(s1)]  # request order
    assert out["assumptions"] == "note" and out["createdBy"] == str(w.user)
    assert resp.headers["ETag"] == out["etag"] == make_etag("basis-version", out["id"], 1)
    second = post(client, w.project, sub, payload(s1))
    assert second.status_code == 201 and second.json()["sequence"] == 2
    assert second.json()["assumptions"] is None
    assert counts(db_engine) == (before[0] + 2, before[1] + 2)
    with db_engine.begin() as conn:
        audit = conn.execute(
            text("SELECT entity_id, entity_revision FROM audit_records WHERE entity_id = :i"),
            {"i": uuid.UUID(out["id"])},
        ).one()
    assert (str(audit[0]), audit[1]) == (out["id"], 1)


def test_replay_returns_the_stored_201_with_one_row(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    body = payload(active_source(w))
    key = str(uuid.uuid4())
    first = post(client, w.project, sub, body, key)
    again = post(client, w.project, sub, body, key)
    assert first.status_code == again.status_code == 201
    assert again.json() == first.json() and again.headers["ETag"] == first.headers["ETag"]
    conflict = post(client, w.project, sub, {**body, "assumptions": "changed"}, key)
    assert (conflict.status_code, conflict.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")
    with db_engine.begin() as conn:
        n: Any = conn.execute(
            text("SELECT count(*) FROM basis_versions WHERE project_id = :p"), {"p": w.project}
        ).scalar_one()
    assert n == 1


def test_viewer_is_forbidden_and_writes_nothing(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine, "VIEWER")
    before = counts(db_engine)
    resp = post(client, w.project, sub, payload(active_source(w)))
    assert resp.status_code == 403 and resp.json()["code"] == "FORBIDDEN"
    assert counts(db_engine) == before


def test_archived_project_is_409(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine, archived=True)
    before = counts(db_engine)
    resp = post(client, w.project, sub, payload(active_source(w)))
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"
    assert counts(db_engine) == before


def test_non_member_and_other_tenant_are_404(client: TestClient, db_engine: Engine) -> None:
    w, _ = setup(db_engine)
    body = payload(active_source(w))
    _, outsider = user(db_engine, w.tenant)
    other = tenant(db_engine)
    _, foreign = user(db_engine, other)
    before = counts(db_engine)
    for sub in (outsider, foreign):
        assert post(client, w.project, sub, body).status_code == 404
    assert counts(db_engine) == before


def test_one_422_lists_every_problem_without_echoing_values(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    other_world, _ = setup(db_engine)
    foreign = active_source(other_world)
    good = active_source(w)
    archived_only = active_source(w, "ARCHIVED")
    before = counts(db_engine)
    resp = post(client, w.project, sub, payload(foreign, good, archived_only, assumptions=SECRET))
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert pointers(resp) == ["/sourceRevisionIds/0", "/sourceRevisionIds/2", "/assumptions"]
    for leaked in (SECRET, str(foreign), str(archived_only)):
        assert leaked not in resp.text
    assert counts(db_engine) == before


@pytest.mark.parametrize("state", ["IN_REVIEW", "SUPERSEDED", "ARCHIVED"])
def test_non_active_reference_state_is_422(
    client: TestClient, db_engine: Engine, state: str
) -> None:
    w, sub = setup(db_engine)
    resp = post(client, w.project, sub, payload(active_source(w, state)))
    assert resp.status_code == 422 and pointers(resp) == ["/sourceRevisionIds/0"]


def test_secret_assumptions_alone_is_422_at_assumptions(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    resp = post(client, w.project, sub, payload(active_source(w), assumptions=SECRET))
    assert resp.status_code == 422 and pointers(resp) == ["/assumptions"]


def test_duplicate_source_ids_are_rejected_by_the_schema(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    src = active_source(w)
    before = counts(db_engine)
    resp = post(client, w.project, sub, payload(src, src))
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert pointers(resp) == ["/sourceRevisionIds"]
    assert counts(db_engine) == before


def test_duplicate_uuid_spellings_are_rejected_at_the_second_index(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    src = active_source(w)
    body = payload(src)
    body["sourceRevisionIds"].append(str(src).upper())
    assert isinstance(client.app, FastAPI)
    # uniqueItems compares strings, so case variants pass the schema but name the same UUID.
    assert client.app.state.contracts.validate("basis-version-create", body) == []
    before = counts(db_engine)
    resp = post(client, w.project, sub, body)
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert pointers(resp) == ["/sourceRevisionIds/1"]
    assert counts(db_engine) == before


def test_create_blocks_on_a_reference_lock_then_sees_the_archive(
    env: dict[str, str], db_engine: Engine
) -> None:
    """PY-9: the create waits on the referenced row; after the archive commits it is a 422."""
    w, sub = setup(db_engine)
    src = active_source(w)
    ref_id = _reference_id(db_engine, src)
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    blocked = lock_timeout_engine(db_engine)
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(blocked))
    app.state.clock = lambda: NOW
    client = TestClient(app)
    result: list[httpx.Response] = []
    thread = threading.Thread(
        target=lambda: result.append(post(client, w.project, sub, payload(src)))
    )
    with db_engine.connect() as holder:
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        holder.execute(
            text("SELECT id FROM project_references WHERE id = :r FOR UPDATE"), {"r": ref_id}
        )
        try:
            thread.start()
            assert len(wait_blocked_by(db_engine, holder_pid)) == 1
            holder.execute(
                text(
                    "UPDATE project_references SET state = 'ARCHIVED', archive_reason = 'x', "
                    "revision = revision + 1 WHERE id = :r"
                ),
                {"r": ref_id},
            )
        finally:
            holder.commit()
    thread.join(DEADLINE)
    assert not thread.is_alive()
    blocked.dispose()
    assert result[0].status_code == 422, result[0].text
    assert pointers(result[0]) == ["/sourceRevisionIds/0"]
    with db_engine.begin() as conn:
        n: Any = conn.execute(
            text("SELECT count(*) FROM basis_versions WHERE project_id = :p"), {"p": w.project}
        ).scalar_one()
    assert n == 0


def _reference_id(engine: Engine, src: uuid.UUID) -> uuid.UUID:
    with engine.begin() as conn:
        found: Any = conn.execute(
            text("SELECT id FROM project_references WHERE source_revision_id = :s"), {"s": src}
        ).scalar_one()
    assert isinstance(found, uuid.UUID)
    return found


def test_create_blocks_on_membership_then_sees_revocation(
    env: dict[str, str], db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    src = active_source(w)
    before = counts(db_engine)
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    blocked = lock_timeout_engine(db_engine)
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(blocked))
    app.state.clock = lambda: NOW
    result: list[httpx.Response] = []
    try:
        with TestClient(app) as client:
            thread = threading.Thread(
                target=lambda: result.append(post(client, w.project, sub, payload(src)))
            )
            try:
                with db_engine.connect() as holder:
                    holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
                    # The preflight can still read the committed active membership. The mutation
                    # must wait for this lock and decide from the revoked membership after commit.
                    holder.execute(
                        text(
                            "UPDATE project_memberships SET active = false "
                            "WHERE project_id = :p AND user_id = :u"
                        ),
                        {"p": w.project, "u": w.user},
                    )
                    try:
                        thread.start()
                        assert len(wait_blocked_by(db_engine, holder_pid)) == 1
                    finally:
                        holder.commit()
            finally:
                if thread.ident is not None:
                    thread.join(DEADLINE)
            assert not thread.is_alive()
        assert len(result) == 1
        assert (result[0].status_code, result[0].json()["code"]) == (404, "NOT_FOUND")
        assert counts(db_engine) == before
    finally:
        blocked.dispose()

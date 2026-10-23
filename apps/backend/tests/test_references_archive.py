"""archiveReference on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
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
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token, user
from tests.test_references_approve import (
    Setup,
    blocked_count,
    decide,
    new_reference,
    setup,
    state,
)
from tests.test_references_create import body as create_body
from tests.test_references_create import post as create_post


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def manager(engine: Engine, s: Setup, role: str = "PROJECT_MANAGER") -> str:
    u, sub = user(engine, s.w.tenant)
    member(engine, s.w.tenant, s.w.project, u, role)
    return sub


def archive(
    client: TestClient,
    s: Setup,
    sub: str,
    ref: dict[str, Any] | None = None,
    *,
    etag: str | bool = True,
    key: str | None = None,
    reason: str = "obsolete",
) -> httpx.Response:
    ref = ref or s.ref
    headers = {**token(sub), "Idempotency-Key": key or str(uuid.uuid4())}
    if etag is True:
        headers["If-Match"] = ref["etag"]
    elif isinstance(etag, str):
        headers["If-Match"] = etag
    resp: httpx.Response = client.post(
        f"/v2/projects/{s.w.project}/references/{ref['id']}/archive",
        json={"reason": reason},
        headers=headers,
    )
    return resp


def audit_count(engine: Engine) -> int:
    with engine.begin() as conn:
        n: Any = conn.execute(
            text("SELECT count(*) FROM audit_records WHERE action = 'reference.archived'")
        ).scalar_one()
    return int(n)


def total_audit(engine: Engine) -> int:
    with engine.begin() as conn:
        n: Any = conn.execute(text("SELECT count(*) FROM audit_records")).scalar_one()
    return int(n)


def force_state(engine: Engine, ref_id: str, st: str) -> None:
    with engine.begin() as conn:
        conn.execute(
            text("UPDATE project_references SET state = :s, archive_reason = :r WHERE id = :i"),
            {"s": st, "r": "old" if st == "ARCHIVED" else None, "i": ref_id},
        )


@pytest.mark.parametrize("st", ["DRAFT", "IN_REVIEW", "APPROVED_ACTIVE"])
def test_archive_each_allowed_state(client: TestClient, db_engine: Engine, st: str) -> None:
    s = setup(client, db_engine)
    sub = manager(db_engine, s)
    force_state(db_engine, s.ref["id"], st)
    resp = archive(client, s, sub, reason="  superseded by plan  ")
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "archiveReference", resp)
    assert resp.status_code == 200, resp.text
    assert resp.json()["state"] == "ARCHIVED"
    assert resp.json()["revision"] == 2
    assert state(db_engine, s.ref["id"]) == ("ARCHIVED", 2)
    listed = client.get(f"/v2/projects/{s.w.project}/references", headers=token(s.creator_sub))
    assert resp.headers["ETag"] == resp.json()["etag"] == listed.json()["items"][0]["etag"]
    assert resp.headers["ETag"] == make_etag("reference", s.ref["id"], 2)
    with db_engine.begin() as conn:
        rows = conn.execute(
            text("SELECT reason FROM audit_records WHERE action = 'reference.archived'")
        ).all()
        stored: Any = conn.execute(text("SELECT archive_reason FROM project_references")).scalar()
    assert [r[0] for r in rows] == ["superseded by plan"]
    assert stored == "superseded by plan"


def test_code_is_reusable_after_archive(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine, code="STD-9")
    sub = manager(db_engine, s)
    assert archive(client, s, sub).status_code == 200
    again = create_post(client, s.w.project, s.creator_sub, create_body(s.w, s.src, code="STD-9"))
    assert again.status_code == 201, again.text


def test_archiving_active_does_not_promote_another(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    sub = manager(db_engine, s)
    assert decide(client, s).status_code == 201
    other = new_reference(client, s, "STD-2")
    active = {**s.ref, "etag": make_etag("reference", s.ref["id"], 2)}
    assert archive(client, s, sub, active).status_code == 200
    assert state(db_engine, other["id"]) == ("IN_REVIEW", 1)


@pytest.mark.parametrize("st", ["SUPERSEDED", "ARCHIVED"])
def test_state_not_archivable(client: TestClient, db_engine: Engine, st: str) -> None:
    s = setup(client, db_engine)
    sub = manager(db_engine, s)
    force_state(db_engine, s.ref["id"], st)
    before = total_audit(db_engine)
    resp = archive(client, s, sub)
    assert resp.status_code == 409
    assert resp.json()["code"] == "REFERENCE_STATE_INVALID"
    assert resp.json()["details"] == {"state": st}
    assert total_audit(db_engine) == before
    assert state(db_engine, s.ref["id"]) == (st, 1)


def test_if_match_missing_and_stale(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    sub = manager(db_engine, s)
    before = total_audit(db_engine)
    assert archive(client, s, sub, etag=False).status_code == 428
    stale = archive(client, s, sub, etag=make_etag("reference", s.ref["id"], 9))
    assert stale.status_code == 409
    assert stale.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert stale.json()["details"] == {"currentRevision": 1}
    assert total_audit(db_engine) == before
    assert state(db_engine, s.ref["id"]) == ("IN_REVIEW", 1)


@pytest.mark.parametrize("reason", ["   ", "\n\t "])
def test_blank_reason(client: TestClient, db_engine: Engine, reason: str) -> None:
    s = setup(client, db_engine)
    sub = manager(db_engine, s)
    before = total_audit(db_engine)
    resp = archive(client, s, sub, reason=reason)
    assert resp.status_code == 422
    errors = resp.json()["fieldErrors"]
    assert (errors[0]["path"], errors[0]["code"]) == ("/reason", "minLength")
    assert total_audit(db_engine) == before
    assert state(db_engine, s.ref["id"]) == ("IN_REVIEW", 1)


def test_engineer_is_forbidden(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    before = total_audit(db_engine)
    resp = archive(client, s, s.creator_sub)
    assert resp.status_code == 403
    assert resp.json()["code"] == "FORBIDDEN"
    assert total_audit(db_engine) == before
    assert state(db_engine, s.ref["id"]) == ("IN_REVIEW", 1)


def test_non_member_is_not_found(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    _, sub = user(db_engine, s.w.tenant)
    resp = archive(client, s, sub)
    assert resp.status_code == 404
    assert audit_count(db_engine) == 0
    assert state(db_engine, s.ref["id"]) == ("IN_REVIEW", 1)


def test_reference_in_another_project_is_not_found(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    other = project(db_engine, s.w.tenant)
    u, osub = user(db_engine, s.w.tenant)
    member(db_engine, s.w.tenant, other, u, "PROJECT_MANAGER")
    resp = client.post(
        f"/v2/projects/{other}/references/{s.ref['id']}/archive",
        json={"reason": "x"},
        headers={**token(osub), "Idempotency-Key": str(uuid.uuid4()), "If-Match": s.ref["etag"]},
    )
    assert resp.status_code == 404
    assert audit_count(db_engine) == 0
    assert state(db_engine, s.ref["id"]) == ("IN_REVIEW", 1)


def test_archived_project(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    sub = manager(db_engine, s)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now()"))
    resp = archive(client, s, sub)
    assert resp.status_code == 409
    assert resp.json()["code"] == "PROJECT_ARCHIVED"
    assert audit_count(db_engine) == 0
    assert state(db_engine, s.ref["id"]) == ("IN_REVIEW", 1)


def test_idempotent_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    sub = manager(db_engine, s)
    key = str(uuid.uuid4())
    first = archive(client, s, sub, key=key)
    again = archive(client, s, sub, key=key)
    assert (first.status_code, again.status_code) == (200, 200)
    assert again.json() == first.json()
    assert again.headers["ETag"] == first.headers["ETag"]
    assert audit_count(db_engine) == 1
    other = archive(client, s, sub, key=key, reason="different")
    assert other.status_code == 409
    assert other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_archive_racing_approve_on_one_etag(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    sub = manager(db_engine, s)
    with db_engine.connect() as holder:
        holder.execute(
            text("SELECT 1 FROM project_references WHERE id = :i FOR UPDATE"),
            {"i": s.ref["id"]},
        )
        with ThreadPoolExecutor(2) as pool:
            futures = [
                pool.submit(archive, client, s, sub),
                pool.submit(decide, client, s),
            ]
            deadline = time.monotonic() + 15
            try:
                while blocked_count(db_engine) < 2:
                    assert time.monotonic() < deadline, "requests never blocked on the row lock"
            finally:
                holder.commit()
        results = [f.result(timeout=30) for f in futures]
    codes = sorted(r.status_code for r in results)
    assert codes in ([200, 409], [201, 409])
    loser = next(r for r in results if r.status_code == 409)
    assert loser.json()["code"] == "PRECONDITION_FAILED_STALE"

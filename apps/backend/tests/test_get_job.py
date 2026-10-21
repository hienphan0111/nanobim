"""GET /v2/projects/{projectId}/jobs/{jobId} through a real PostgreSQL."""

from __future__ import annotations

import uuid

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.api.routes.jobs import job_location
from nanobim_backend.app.jobs import accept_job
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.domain.jobs import JobSpec, RetryClass
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user

SPEC = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)
JOB_KEYS = {"jobId", "state", "progress", "correlationId"}


@pytest.fixture
def app_client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def make_job(engine: Engine, tid: uuid.UUID, pid: uuid.UUID) -> uuid.UUID:
    return accept_job(SqlUnitOfWork(engine), tid, pid, uuid.uuid4(), SPEC, uuid.uuid4())


def setup(engine: Engine) -> tuple[uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, "VIEWER")
    return t, pid, sub


def test_get_job_matches_contract(app_client: TestClient, db_engine: Engine) -> None:
    t, pid, sub = setup(db_engine)
    jid = make_job(db_engine, t, pid)
    resp = app_client.get(job_location(pid, jid), headers=token(sub))
    assert resp.status_code == 200
    assert set(resp.json()) == JOB_KEYS
    assert resp.headers["ETag"] == make_etag("job", str(jid), 1)
    assert isinstance(app_client.app, FastAPI)
    assert_route_matches_contract(app_client.app, "getJob", resp)


def update(engine: Engine, jid: uuid.UUID, sets: str) -> None:
    with engine.begin() as conn:
        conn.execute(text(f"UPDATE jobs SET {sets} WHERE id = :i"), {"i": jid})


def test_etag_tracks_revision(app_client: TestClient, db_engine: Engine) -> None:
    t, pid, sub = setup(db_engine)
    jid = make_job(db_engine, t, pid)

    def etag() -> str:
        return str(app_client.get(job_location(pid, jid), headers=token(sub)).headers["ETag"])

    first = etag()
    update(db_engine, jid, "heartbeat_at = now(), lease_until = now(), updated_at = now()")
    assert etag() == first
    update(db_engine, jid, "progress = 0.5")
    second = etag()
    assert second != first
    update(db_engine, jid, "state = 'RUNNING'")
    assert etag() != second


@pytest.mark.parametrize(
    ("column", "value"),
    [
        ("result_ref", "'result-1'"),
        (
            "error",
            "jsonb_build_object('code', 'INTERNAL_ERROR', 'message', 'test failure', "
            "'correlationId', '00000000-0000-4000-8000-000000000001', 'retryable', false)",
        ),
        ("cancel_requested_at", "'2026-10-21T12:00:00Z'::timestamptz"),
    ],
)
def test_nullable_fields_bump_revision_only_when_changed(
    app_client: TestClient, db_engine: Engine, column: str, value: str
) -> None:
    t, pid, sub = setup(db_engine)
    jid = make_job(db_engine, t, pid)
    assert isinstance(app_client.app, FastAPI)

    for assignment, revision in [(value, 2), (value, 2), ("NULL", 3), ("NULL", 3)]:
        update(db_engine, jid, f"{column} = {assignment}")
        resp = app_client.get(job_location(pid, jid), headers=token(sub))
        assert resp.status_code == 200
        assert resp.headers["ETag"] == make_etag("job", str(jid), revision)
        assert_route_matches_contract(app_client.app, "getJob", resp)


def test_other_project_and_tenant_are_identical_404(
    app_client: TestClient, db_engine: Engine
) -> None:
    t, p1, sub = setup(db_engine)
    uid2, _ = user(db_engine, t)
    p2 = project(db_engine, t)
    member(db_engine, t, p2, uid2, "VIEWER")
    other_t = tenant(db_engine)
    p3 = project(db_engine, other_t)
    cross_project = make_job(db_engine, t, p2)
    cross_tenant = make_job(db_engine, other_t, p3)

    def body(pid: uuid.UUID, jid: uuid.UUID) -> dict[str, object]:
        resp = app_client.get(job_location(pid, jid), headers=token(sub))
        assert resp.status_code == 404
        out: dict[str, object] = resp.json()
        out.pop("correlationId")
        return out

    missing = body(p1, uuid.uuid4())
    assert missing["code"] == "NOT_FOUND"
    assert body(p1, cross_project) == missing
    assert body(p1, cross_tenant) == missing


def test_auth_failures(app_client: TestClient, db_engine: Engine) -> None:
    t, pid, sub = setup(db_engine)
    jid = make_job(db_engine, t, pid)
    _, outsider = user(db_engine, t)
    assert app_client.get(job_location(pid, jid), headers=token(outsider)).status_code == 404
    assert app_client.get(job_location(pid, jid)).status_code == 401
    bad = app_client.get(f"/v2/projects/{pid}/jobs/not-a-uuid", headers=token(sub))
    assert bad.status_code == 400
    assert bad.json()["code"] == "VALIDATION_FAILED"

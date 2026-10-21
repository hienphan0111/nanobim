"""POST /v2/projects/{projectId}/jobs/{jobId}/cancel through a real PostgreSQL."""

from __future__ import annotations

import threading
import uuid

import httpx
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


@pytest.fixture
def app_client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def setup(
    engine: Engine, role: str = "ENGINEER", t: uuid.UUID | None = None
) -> tuple[uuid.UUID, uuid.UUID, str, uuid.UUID]:
    t = t or tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    jid = accept_job(SqlUnitOfWork(engine), t, pid, uuid.uuid4(), SPEC, uuid.uuid4())
    return t, pid, sub, jid


def etag(jid: uuid.UUID, revision: int = 1) -> str:
    return make_etag("job", str(jid), revision)


def post(
    client: TestClient,
    pid: uuid.UUID,
    jid: uuid.UUID,
    sub: str,
    *,
    if_match: str | None,
    key: uuid.UUID | None = None,
    body: object | None = None,
) -> httpx.Response:
    headers = {**token(sub), "Idempotency-Key": str(key or uuid.uuid4())}
    if if_match is not None:
        headers["If-Match"] = if_match
    resp: httpx.Response = client.post(
        job_location(pid, jid) + "/cancel",
        headers=headers,
        json={"reason": "stop"} if body is None else body,
    )
    return resp


def sql(engine: Engine, query: str, **params: object) -> list[dict[str, object]]:
    with engine.connect() as conn:
        return [dict(r) for r in conn.execute(text(query), params).mappings()]


def outbox_count(engine: Engine, jid: uuid.UUID) -> int:
    rows = sql(
        engine,
        "SELECT count(*) AS n FROM outbox WHERE payload->>'jobId' = :j AND topic <> 'job.accepted'",
        j=str(jid),
    )
    return int(str(rows[0]["n"]))


def test_queued_job_is_cancelled(app_client: TestClient, db_engine: Engine) -> None:
    _, pid, sub, jid = setup(db_engine)
    resp = post(app_client, pid, jid, sub, if_match=etag(jid))
    assert resp.status_code == 202
    assert resp.json()["state"] == "CANCELLED"
    assert resp.headers["Location"] == job_location(pid, jid)
    got = app_client.get(job_location(pid, jid), headers=token(sub))
    assert resp.headers["ETag"] == got.headers["ETag"]
    assert isinstance(app_client.app, FastAPI)
    assert_route_matches_contract(app_client.app, "cancelJob", resp)


def test_running_job_becomes_cancel_requested(app_client: TestClient, db_engine: Engine) -> None:
    _, pid, sub, jid = setup(db_engine)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'RUNNING' WHERE id = :i"), {"i": jid})
    current = app_client.get(job_location(pid, jid), headers=token(sub)).headers["ETag"]
    resp = post(app_client, pid, jid, sub, if_match=current)
    assert resp.status_code == 202
    assert resp.json()["state"] == "CANCEL_REQUESTED"


def test_terminal_job_is_409(app_client: TestClient, db_engine: Engine) -> None:
    _, pid, sub, jid = setup(db_engine)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'SUCCEEDED' WHERE id = :i"), {"i": jid})
    current = app_client.get(job_location(pid, jid), headers=token(sub)).headers["ETag"]
    resp = post(app_client, pid, jid, sub, if_match=current)
    assert resp.status_code == 409
    assert resp.json()["code"] == "JOB_ALREADY_TERMINAL"


def test_missing_and_stale_if_match(app_client: TestClient, db_engine: Engine) -> None:
    _, pid, sub, jid = setup(db_engine)
    missing = post(app_client, pid, jid, sub, if_match=None)
    assert missing.status_code == 428
    stale_etag = etag(jid)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET progress = 0.5 WHERE id = :i"), {"i": jid})
    key = uuid.uuid4()
    stale = post(app_client, pid, jid, sub, if_match=stale_etag, key=key)
    assert stale.status_code == 409
    assert stale.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert sql(db_engine, "SELECT state FROM jobs WHERE id = :i", i=jid)[0]["state"] == "QUEUED"
    # No idempotency record was left: the same key works with a fresh ETag.
    fresh = post(app_client, pid, jid, sub, if_match=etag(jid, 2), key=key)
    assert fresh.status_code == 202


def test_replay_and_conflict(app_client: TestClient, db_engine: Engine) -> None:
    _, pid, sub, jid = setup(db_engine)
    key = uuid.uuid4()
    first = post(app_client, pid, jid, sub, if_match=etag(jid), key=key)
    second = post(app_client, pid, jid, sub, if_match=etag(jid), key=key)
    assert first.status_code == second.status_code == 202
    assert first.json() == second.json()
    for h in ("Location", "ETag"):
        assert first.headers[h] == second.headers[h]
    assert outbox_count(db_engine, jid) == 1
    other = post(app_client, pid, jid, sub, if_match=etag(jid), key=key, body={"reason": "y"})
    assert other.status_code == 409
    assert other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_concurrent_cancels_one_wins(app_client: TestClient, db_engine: Engine) -> None:
    _, pid, sub, jid = setup(db_engine)
    results: list[httpx.Response] = []
    barrier = threading.Barrier(2)

    def run() -> None:
        barrier.wait()
        results.append(post(app_client, pid, jid, sub, if_match=etag(jid)))

    threads = [threading.Thread(target=run) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    winner, loser = sorted(results, key=lambda r: r.status_code)
    assert (winner.status_code, loser.status_code) == (202, 409)
    # The loser re-reads the bumped revision under the lock; a check made before the lock would
    # pass and end in JOB_ALREADY_TERMINAL instead.
    assert loser.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert outbox_count(db_engine, jid) == 1


def test_authorization_and_validation(app_client: TestClient, db_engine: Engine) -> None:
    t, pid, sub, jid = setup(db_engine, "VIEWER")
    assert post(app_client, pid, jid, sub, if_match=etag(jid)).status_code == 403

    _, pid2, sub2, jid2 = setup(db_engine, t=t)
    assert post(app_client, pid2, jid, sub2, if_match=etag(jid)).status_code == 404

    for body in ({}, {"reason": "x", "extra": 1}, {"reason": ""}):
        resp = post(app_client, pid2, jid2, sub2, if_match=etag(jid2), body=body)
        assert resp.status_code == 400
        assert resp.json()["code"] == "VALIDATION_FAILED"

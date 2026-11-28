"""PY-9: prove page/completion blocking and authorization rechecks on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import Future, ThreadPoolExecutor

import httpx
import pytest
from sqlalchemy import Engine, text

from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.model_snapshots import put_model_snapshot_page
from nanobim_backend.domain.model_snapshots import compute_content_sha256
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_model_snapshots_create import World, count
from tests.test_model_snapshots_create_concurrency import LOCKS, _blocked_by, _client
from tests.test_model_snapshots_pages import complete, element, make, page, put


def wait_blocked(engine: Engine, holder_pid: int, future: Future[httpx.Response]) -> None:
    deadline = time.monotonic() + 15
    while not _blocked_by(engine, holder_pid):
        assert not future.done(), "request finished without blocking on the holder"
        assert time.monotonic() < deadline, "request never blocked on the holder"


@pytest.mark.parametrize("operation", ["put", "complete"])
def test_uncommitted_page_blocks_conflicting_put_and_completion(
    env: dict[str, str], db_engine: Engine, operation: str
) -> None:
    w = World(db_engine)
    client = _client(env, db_engine)
    sid = make(client, w, pages=1)
    scope = ProjectScope(w.tenant, w.pid, w.uid, frozenset())
    with ThreadPoolExecutor(1) as pool:
        with SqlUnitOfWork(db_engine) as holder:
            holder_pid = int(holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one())
            put_model_snapshot_page(holder, scope, uuid.UUID(sid), 0, page(0))
            if operation == "put":
                future = pool.submit(put, client, w, sid, 0, [element(99)])
            else:
                future = pool.submit(complete, client, w, sid)
            wait_blocked(db_engine, holder_pid, future)
        resp = future.result(timeout=30)
    if operation == "put":
        assert (resp.status_code, resp.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")
        assert count(db_engine, "SELECT count(*) FROM model_snapshot_pages") == 1
    else:
        assert resp.status_code == 200, resp.text
        assert resp.json()["contentSha256"] == compute_content_sha256([page(0)])


@pytest.mark.parametrize("operation", ["put", "complete"])
@pytest.mark.parametrize(
    ("statement", "status", "code"), [c[1:] for c in LOCKS], ids=[c[0] for c in LOCKS]
)
def test_revocation_or_archive_committed_while_blocked_refuses_mutation(
    env: dict[str, str],
    db_engine: Engine,
    operation: str,
    statement: str,
    status: int,
    code: str,
) -> None:
    w = World(db_engine)
    client = _client(env, db_engine)
    sid = make(client, w, pages=1)
    if operation == "complete":
        assert put(client, w, sid, 0, page(0)).status_code == 200
    with ThreadPoolExecutor(1) as pool:
        with db_engine.connect() as holder:
            holder_pid = int(holder.execute(text("SELECT pg_backend_pid()")).scalar_one())
            holder.execute(text(statement), {"user": w.uid, "project": w.pid})
            if operation == "put":
                future = pool.submit(put, client, w, sid, 0, page(0))
            else:
                future = pool.submit(complete, client, w, sid)
            wait_blocked(db_engine, holder_pid, future)
            holder.commit()
        resp = future.result(timeout=30)
    assert (resp.status_code, resp.json()["code"]) == (status, code), resp.text
    assert count(db_engine, "SELECT count(*) FROM model_snapshots WHERE state = 'RECEIVING'") == 1
    assert count(db_engine, "SELECT count(*) FROM model_snapshot_pages") == int(
        operation == "complete"
    )
    assert (
        count(
            db_engine,
            "SELECT count(*) FROM audit_records WHERE action = 'model_snapshot.completed'",
        )
        == 0
    )

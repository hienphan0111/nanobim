"""startCheck decides from locked rows (PY-9): archive and revocation races."""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import Engine, text

from tests.test_checks_start import World, jobs_of, runs, start
from tests.test_model_snapshots_create import count
from tests.test_model_snapshots_create_concurrency import _blocked_by, _client


@pytest.mark.parametrize("commit", [True, False])
@pytest.mark.parametrize(
    ("statement", "status", "code"),
    [
        (
            "UPDATE projects SET archived_at = now() WHERE id = :p",
            409,
            "PROJECT_ARCHIVED",
        ),
        (
            "UPDATE project_memberships SET active = false WHERE project_id = :p AND user_id = :u",
            404,
            "NOT_FOUND",
        ),
        ("UPDATE users SET active = false WHERE id = :u", 404, "NOT_FOUND"),
    ],
    ids=["archive", "membership-revoked", "user-deactivated"],
)
def test_state_change_concurrent_with_start(
    env: dict[str, str], db_engine: Engine, commit: bool, statement: str, status: int, code: str
) -> None:
    w = World(db_engine)
    client = _client(env, db_engine)
    body = w.check_body(w.snapshot(client))
    with db_engine.connect() as holder:
        holder_pid = int(holder.execute(text("SELECT pg_backend_pid()")).scalar_one())
        holder.execute(text(statement), {"p": w.pid, "u": w.uid})
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(start, client, w.pid, w.sub, body)
            deadline = time.monotonic() + 15
            try:
                while not _blocked_by(db_engine, holder_pid):
                    assert not future.done(), "start finished without blocking on the state change"
                    assert time.monotonic() < deadline, "start never blocked on the state change"
            finally:
                holder.commit() if commit else holder.rollback()
            resp = future.result(timeout=30)
    if commit:
        assert (resp.status_code, resp.json()["code"]) == (status, code), resp.text
        assert runs(db_engine) == 0
        assert jobs_of(db_engine, w.pid) == 0
        assert (
            count(
                db_engine, "SELECT count(*) FROM audit_records WHERE action = 'check_run.started'"
            )
            == 0
        )
        assert (
            count(
                db_engine,
                "SELECT count(*) FROM outbox WHERE payload->>'kind' = 'check.run' "
                "AND project_id = :p",
                p=w.pid,
            )
            == 0
        )
        assert (
            count(
                db_engine,
                "SELECT count(*) FROM idempotency_records WHERE operation_id = 'startCheck' "
                "AND actor_id = :u",
                u=str(w.uid),
            )
            == 0
        )
    else:
        assert resp.status_code == 202, resp.text
        assert runs(db_engine) == 1

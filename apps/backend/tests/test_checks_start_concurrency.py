"""startCheck decides from locked rows (PY-9): an archive committed meanwhile wins."""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import Engine, text

from tests.test_checks_start import World, runs, start
from tests.test_model_snapshots_create_concurrency import _blocked_by, _client


@pytest.mark.parametrize("commit", [True, False])
def test_archive_concurrent_with_start(
    env: dict[str, str], db_engine: Engine, commit: bool
) -> None:
    w = World(db_engine)
    client = _client(env, db_engine)
    body = w.check_body(w.snapshot(client))
    with db_engine.connect() as holder:
        holder_pid = int(holder.execute(text("SELECT pg_backend_pid()")).scalar_one())
        holder.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": w.pid})
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(start, client, w.pid, w.sub, body)
            deadline = time.monotonic() + 15
            try:
                while not _blocked_by(db_engine, holder_pid):
                    assert not future.done(), "start finished without blocking on the archive"
                    assert time.monotonic() < deadline, "start never blocked on the archive"
            finally:
                holder.commit() if commit else holder.rollback()
            resp = future.result(timeout=30)
    if commit:
        assert (resp.status_code, resp.json()["code"]) == (409, "PROJECT_ARCHIVED")
        assert runs(db_engine) == 0
    else:
        assert resp.status_code == 202, resp.text
        assert runs(db_engine) == 1

import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine, session_scope
from tests.conftest import ENV


def test_skip_locked_skips_row_locked_by_other_connection(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("CREATE TABLE IF NOT EXISTS jobs_probe (id int PRIMARY KEY)"))
        conn.execute(text("INSERT INTO jobs_probe VALUES (1), (2) ON CONFLICT DO NOTHING"))
    query = text("SELECT id FROM jobs_probe ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1")
    with db_engine.connect() as first, db_engine.connect() as second:
        assert first.execute(query).scalar_one() == 1
        assert second.execute(query).scalar_one() == 2
        first.rollback()
        second.rollback()


def test_session_scope_commits_and_rolls_back(db_engine: Engine) -> None:
    with session_scope(db_engine) as session:
        session.execute(text("CREATE TABLE IF NOT EXISTS scope_probe (id int)"))
    with pytest.raises(RuntimeError), session_scope(db_engine) as session:
        session.execute(text("INSERT INTO scope_probe VALUES (1)"))
        raise RuntimeError("boom")
    with session_scope(db_engine) as session:
        assert session.execute(text("SELECT count(*) FROM scope_probe")).scalar_one() == 0


def _migrate(url: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, **ENV, "NANOBIM_DATABASE_URL": url}
    return subprocess.run(
        [sys.executable, "-m", "nanobim_backend.infra.migrate", "upgrade"],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_concurrent_migrate_cli_leaves_single_version_row(pg_url: str) -> None:
    results: list[subprocess.CompletedProcess[str]] = []
    threads = [threading.Thread(target=lambda: results.append(_migrate(pg_url))) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert [r.returncode for r in results] == [0, 0], [r.stderr for r in results]
    engine = make_engine(pg_url)
    try:
        with engine.connect() as conn:
            rows = conn.execute(text("SELECT version_num FROM alembic_version")).all()
    finally:
        engine.dispose()
    assert [r[0] for r in rows] == ["0001"]


def test_create_app_does_not_connect_to_database() -> None:
    unreachable = "postgresql+psycopg://nobody@127.0.0.1:1/none"
    app = create_app(Settings.from_env({**ENV, "NANOBIM_DATABASE_URL": unreachable}))
    assert app.state.settings.database_url == unreachable


def test_server_is_stopped_after_session(pytester: pytest.Pytester) -> None:
    pg_ctl = shutil.which("pg_ctl")
    if pg_ctl is None:
        pytest.skip("pg_ctl not on PATH")
    pytester.makeconftest(Path(__file__).with_name("conftest.py").read_text())
    pytester.makepyfile(
        """
        from pathlib import Path

        def test_it(pg_url: str) -> None:
            Path("url.txt").write_text(pg_url)
        """
    )
    pytester.syspathinsert(Path(__file__).resolve().parent.parent / "src")
    result = pytester.runpytest_subprocess()
    result.assert_outcomes(passed=1)
    port = int(pytester.path.joinpath("url.txt").read_text().split(":")[-1].split("/")[0])
    probe = subprocess.run(
        [shutil.which("pg_isready") or "pg_isready", "-h", "127.0.0.1", "-p", str(port)],
        capture_output=True,
        check=False,
    )
    assert probe.returncode != 0

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine, session_scope
from nanobim_backend.infra.migrate import MIGRATION_LOCK_KEY
from tests.conftest import ENV, _postgres_server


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


def test_concurrent_migrate_cli_leaves_single_version_row(pg_url: str) -> None:
    engine = make_engine(pg_url)
    processes: list[subprocess.Popen[str]] = []
    try:
        with engine.connect() as conn:
            # Hold the lock until both CLI processes are demonstrably waiting on it.
            # Merely launching two fast, empty migrations can miss the race entirely.
            conn.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": MIGRATION_LOCK_KEY})
            for _ in range(2):
                processes.append(
                    subprocess.Popen(
                        [sys.executable, "-m", "nanobim_backend.infra.migrate", "upgrade"],
                        env={**os.environ, **ENV, "NANOBIM_DATABASE_URL": pg_url},
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                    )
                )
            deadline = time.monotonic() + 15
            while True:
                waiting: int = conn.execute(
                    text(
                        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' "
                        "AND NOT granted AND classid = :high AND objid = :low"
                    ),
                    {"high": MIGRATION_LOCK_KEY >> 32, "low": MIGRATION_LOCK_KEY & 0xFFFFFFFF},
                ).scalar_one()
                if waiting == 2:
                    break
                assert time.monotonic() < deadline, "Both migrators must wait for the advisory lock"
                assert all(p.poll() is None for p in processes), "Migrator bypassed the lock"
                time.sleep(0.05)
            conn.rollback()
            for process in processes:
                _, stderr = process.communicate(timeout=15)
                assert process.returncode == 0, stderr
            rows = conn.execute(text("SELECT version_num FROM alembic_version")).all()
    finally:
        for process in processes:
            if process.poll() is None:
                process.kill()
            process.communicate()
        engine.dispose()
    assert [r[0] for r in rows] == ["0018"]


def test_create_app_does_not_connect_to_database() -> None:
    unreachable = "postgresql+psycopg://nobody@127.0.0.1:1/none"
    app = create_app(Settings.from_env({**ENV, "NANOBIM_DATABASE_URL": unreachable}))
    assert app.state.settings.database_url == unreachable


@pytest.mark.parametrize("fail_test", [False, True])
def test_server_is_stopped_after_session(pytester: pytest.Pytester, fail_test: bool) -> None:
    if shutil.which("initdb") is None:
        pytest.skip("initdb not on PATH; backend DB tests skipped")
    pytester.makeconftest(Path(__file__).with_name("conftest.py").read_text(encoding="utf-8"))
    pytester.makepyfile(
        f"""
        from pathlib import Path

        def test_it(pg_url: str) -> None:
            Path("url.txt").write_text(pg_url, encoding="utf-8")
            assert not {fail_test}
        """
    )
    pytester.syspathinsert(Path(__file__).resolve().parent.parent / "src")
    result = pytester.runpytest_subprocess()
    result.assert_outcomes(passed=int(not fail_test), failed=int(fail_test))
    port = int(
        pytester.path.joinpath("url.txt").read_text(encoding="utf-8").split(":")[-1].split("/")[0]
    )
    probe = subprocess.run(
        [shutil.which("pg_isready") or "pg_isready", "-h", "127.0.0.1", "-p", str(port)],
        capture_output=True,
        check=False,
    )
    assert probe.returncode != 0


def test_missing_pg_ctl_fails_instead_of_skipping(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(shutil, "which", lambda name: "/bin/initdb" if name == "initdb" else None)
    with (
        pytest.raises(pytest.fail.Exception, match="pg_ctl is not on PATH"),
        _postgres_server(),
    ):
        pytest.fail("Server must not start without pg_ctl")


def test_server_stops_when_start_command_reports_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    run = subprocess.run
    data_dirs: list[Path] = []
    statuses: list[int] = []

    def run_with_start_failure(
        args: list[str], *, check: bool, capture_output: bool
    ) -> subprocess.CompletedProcess[bytes]:
        result = run(args, check=check, capture_output=capture_output)
        if args[-1] == "start":
            data_dirs.append(Path(args[args.index("-D") + 1]))
            raise subprocess.CalledProcessError(1, args, stderr=b"injected startup timeout")
        if args[-1] == "status":
            statuses.append(result.returncode)
        return result

    monkeypatch.setattr(subprocess, "run", run_with_start_failure)
    with (
        pytest.raises(subprocess.CalledProcessError, match="exit status 1"),
        _postgres_server(),
    ):
        pytest.fail("Injected startup failure must propagate")
    assert statuses == [3]  # pg_ctl verified the server stopped before its directory was removed.
    assert len(data_dirs) == 1
    assert not data_dirs[0].parent.exists()

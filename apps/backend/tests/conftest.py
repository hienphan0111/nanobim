import shutil
import socket
import subprocess
import tempfile
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import upgrade

ENV = {
    "NANOBIM_DATABASE_URL": "postgresql+psycopg://user:s3cretpw@db:5432/nano",
    "NANOBIM_OBJECT_STORE_ENDPOINT": "http://rustfs:9000",
    "NANOBIM_OBJECT_STORE_BUCKET": "nanobim",
    "NANOBIM_OIDC_ISSUER": "https://idp.example",
    "NANOBIM_OIDC_AUDIENCE": "nanobim-api",
    "NANOBIM_CURSOR_SECRET": "test-cursor-secret-0123456789abcdef-xyz",
}


@pytest.fixture
def env() -> dict[str, str]:
    return dict(ENV)


@pytest.fixture
def settings(env: dict[str, str]) -> Settings:
    return Settings.from_env(env)


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _admin_url(base: str, database: str) -> str:
    return f"{base}/{database}"


@contextmanager
def _postgres_server() -> Iterator[str]:
    """Start a throwaway PostgreSQL in a temp dir; yield ``postgresql+psycopg://host:port``."""
    initdb = shutil.which("initdb")
    pg_ctl = shutil.which("pg_ctl")
    if initdb is None:
        pytest.skip("initdb not on PATH; backend DB tests skipped")
    if pg_ctl is None:
        pytest.fail("initdb is available but pg_ctl is not on PATH")
    root = Path(tempfile.mkdtemp(prefix="nanobim-pg-"))
    data = root / "data"
    port = _free_port()
    start_attempted = False
    try:
        subprocess.run(
            [initdb, "-D", str(data), "-A", "trust", "-E", "UTF8", "-U", "postgres"],
            check=True,
            capture_output=True,
        )
        options = (
            f"-c fsync=off -c port={port} -c listen_addresses=127.0.0.1 "
            f"-c unix_socket_directories={root}"
        )
        start_attempted = True
        subprocess.run(
            [pg_ctl, "-D", str(data), "-l", str(root / "pg.log"), "-w", "-o", options, "start"],
            check=True,
            capture_output=True,
        )
        yield f"postgresql+psycopg://postgres@127.0.0.1:{port}"
    finally:
        # pg_ctl can time out after launching the server. Its exit status alone
        # does not tell us whether there is a process to stop.
        if (data / "postmaster.pid").exists():
            subprocess.run(
                [pg_ctl, "-D", str(data), "-m", "immediate", "-w", "stop"],
                check=True,
                capture_output=True,
            )
        if start_attempted:
            status = subprocess.run(
                [pg_ctl, "-D", str(data), "status"], check=False, capture_output=True
            )
            if status.returncode != 3:
                pytest.fail(f"PostgreSQL did not stop; preserving data directory at {data}")
        shutil.rmtree(root, ignore_errors=True)


@pytest.fixture(scope="session")
def pg_server() -> Iterator[str]:
    with _postgres_server() as url:
        yield url


def _execute_autocommit(base: str, statement: str) -> None:
    engine = make_engine(_admin_url(base, "postgres"))
    try:
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            conn.execute(text(statement))
    finally:
        engine.dispose()


@pytest.fixture(scope="session")
def pg_url(pg_server: str) -> str:
    """URL of a fresh, empty database on the session server."""
    _execute_autocommit(pg_server, "CREATE DATABASE nanobim_test")
    return _admin_url(pg_server, "nanobim_test")


@pytest.fixture(scope="session")
def pg_template(pg_server: str) -> str:
    """Name of a template database already migrated to head."""
    _execute_autocommit(pg_server, "CREATE DATABASE nanobim_template")
    upgrade(_admin_url(pg_server, "nanobim_template"))
    return "nanobim_template"


@pytest.fixture(scope="module")
def db_url(pg_server: str, pg_template: str) -> str:
    """URL of a fresh per-module database cloned from the migrated template."""
    name = f"nanobim_{uuid.uuid4().hex}"
    _execute_autocommit(pg_server, f'CREATE DATABASE "{name}" TEMPLATE "{pg_template}"')
    return _admin_url(pg_server, name)


@pytest.fixture(scope="module")
def db_engine(db_url: str) -> Iterator[Engine]:
    engine = make_engine(db_url)
    try:
        yield engine
    finally:
        engine.dispose()


@pytest.fixture(autouse=True)
def _clean_tenants(request: pytest.FixtureRequest) -> None:
    """One issuer is one tenant, so tests sharing a module database start from no tenants."""
    if "db_engine" in request.fixturenames:
        engine: Engine = request.getfixturevalue("db_engine")
        with engine.begin() as conn:
            conn.execute(text("TRUNCATE tenants CASCADE"))


pytest_plugins = ["pytester"]

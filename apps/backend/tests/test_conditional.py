import threading
import time
from typing import Any

import pytest
from fastapi import Depends, FastAPI, Response
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text
from sqlalchemy.orm import Session

from nanobim_backend.api.conditional import check_precondition, etag_headers, require_if_match
from nanobim_backend.api.contracts import get_registry
from nanobim_backend.api.main import create_app
from nanobim_backend.app.errors import AppError
from nanobim_backend.domain.etag import make_etag, matches
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import session_scope

CURRENT = make_etag("widget", "w-1234567", 41)


def test_make_etag_deterministic_opaque_and_revision_sensitive() -> None:
    assert make_etag("widget", "w-1234567", 41) == CURRENT
    assert make_etag("widget", "w-1234567", 42) != CURRENT
    assert make_etag("gadget", "w-1234567", 41) != CURRENT
    assert CURRENT.startswith('"') and CURRENT.endswith('"')
    assert not CURRENT.startswith("W/")
    assert "w-1234567" not in CURRENT and "41" not in CURRENT


@pytest.mark.parametrize(
    "header",
    [
        f"W/{CURRENT}",
        "*",
        f"{CURRENT}, {CURRENT}",
        f'{CURRENT}, "b"',
        "",
        '""',
        make_etag("widget", "w-1234567", 40),
    ],
)
def test_matches_rejects(header: str) -> None:
    assert not matches(header, CURRENT)


def test_matches_exact() -> None:
    assert matches(CURRENT, CURRENT)


def make_app(settings: Settings) -> FastAPI:
    app = create_app(settings)

    @app.put("/things")
    def put(response: Response, if_match: str = Depends(require_if_match())) -> dict[str, Any]:
        check_precondition(if_match, CURRENT)
        response.headers.update(etag_headers(CURRENT))
        return {}

    return app


def test_missing_header_is_428(settings: Settings) -> None:
    resp = TestClient(make_app(settings)).put("/things")
    assert resp.status_code == 428
    assert resp.json()["code"] == "PRECONDITION_REQUIRED"
    assert get_registry().validate("error", resp.json()) == []


@pytest.mark.parametrize("header", [f"W/{CURRENT}", "*", f'{CURRENT}, "b"', ""])
def test_bad_header_is_409(settings: Settings, header: str) -> None:
    resp = TestClient(make_app(settings)).put("/things", headers={"If-Match": header})
    assert resp.status_code == 409
    assert resp.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert get_registry().validate("error", resp.json()) == []


def test_exact_etag_passes_and_sets_header(settings: Settings) -> None:
    resp = TestClient(make_app(settings)).put("/things", headers={"If-Match": CURRENT})
    assert resp.status_code == 200
    assert resp.headers["ETag"] == CURRENT


def test_check_precondition_raises_app_error() -> None:
    with pytest.raises(AppError) as info:
        check_precondition("*", CURRENT)
    assert info.value.status == 409


def _wait_for_lock_waiter(s: Session) -> None:
    """Block until another backend in this database is waiting on a lock."""
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        waiting: int = s.execute(
            text(
                "SELECT count(*) FROM pg_stat_activity"
                " WHERE datname = current_database() AND wait_event_type = 'Lock'"
            )
        ).scalar_one()
        if waiting:
            return
        time.sleep(0.01)
    raise AssertionError("second writer never blocked on the row lock")


def test_concurrent_updates_with_same_etag_one_wins(db_engine: Engine) -> None:
    with session_scope(db_engine) as s:
        s.execute(text("CREATE TABLE etag_probe (id text PRIMARY KEY, revision int NOT NULL)"))
        s.execute(text("INSERT INTO etag_probe VALUES ('r1', 1)"))
    etag = make_etag("probe", "r1", 1)
    barrier = threading.Barrier(2)
    first_writer = threading.Lock()
    results: list[str] = []

    def update() -> None:
        try:
            with session_scope(db_engine) as s:
                s.execute(text("SELECT 1"))  # open both connections before racing
                barrier.wait(timeout=10)
                revision: int = s.execute(
                    text("SELECT revision FROM etag_probe WHERE id = 'r1' FOR UPDATE")
                ).scalar_one()
                check_precondition(etag, make_etag("probe", "r1", revision))
                s.execute(text("UPDATE etag_probe SET revision = revision + 1 WHERE id = 'r1'"))
                # The first writer commits only once the other one is blocked, so both overlap
                # deterministically; without FOR UPDATE both would pass the check (lost update).
                if first_writer.acquire(blocking=False):
                    _wait_for_lock_waiter(s)
            results.append("ok")
        except AppError as exc:
            results.append(str(exc.status))

    threads = [threading.Thread(target=update) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert sorted(results) == ["409", "ok"]
    with session_scope(db_engine) as s:
        assert s.execute(text("SELECT revision FROM etag_probe")).scalar_one() == 2

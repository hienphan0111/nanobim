"""GET /v2/projects/{projectId}/events (SSE) through a real PostgreSQL."""

from __future__ import annotations

import json
import threading
import time
import uuid
from typing import Any

import httpx
import jwt
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.events import append_event
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import (
    AUDIENCE,
    ISSUER,
    NOW,
    PRIVATE,
    Keys,
    member,
    project,
    tenant,
    token,
    user,
)

SHORT = {
    "NANOBIM_SSE_POLL_SECONDS": "0.05",
    "NANOBIM_SSE_HEARTBEAT_SECONDS": "0.2",
    "NANOBIM_SSE_MAX_STREAM_SECONDS": "1",
}


def build(env: dict[str, str], engine: Engine, **extra: str) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER, **SHORT, **extra})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    return build(env, db_engine)


def setup(engine: Engine) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, "VIEWER")
    return t, pid, uid, sub


def add(engine: Engine, t: uuid.UUID, pid: uuid.UUID) -> uuid.UUID:
    uow = SqlUnitOfWork(engine)
    with uow:
        return append_event(
            uow,
            tenant_id=t,
            project_id=pid,
            type="job.completed",
            aggregate_id=uuid.uuid4(),
            aggregate_revision=1,
            correlation_id=uuid.uuid4(),
            causation_id=None,
            payload={"jobId": str(uuid.uuid4()), "status": "SUCCEEDED"},
        )


def frames(body: str) -> list[dict[str, Any]]:
    out = []
    for block in body.split("\n\n"):
        if block.startswith("id: "):
            lines = block.split("\n")
            assert lines[1].startswith("event: ")
            assert lines[2].startswith("data: ")
            out.append(
                {"id": lines[0][4:], "event": lines[1][7:], "data": json.loads(lines[2][6:])}
            )
    return out


def later(seconds: float, fn: Any) -> threading.Thread:
    def run() -> None:
        time.sleep(seconds)
        fn()

    thread = threading.Thread(target=run)
    thread.start()
    return thread


def url(pid: uuid.UUID) -> str:
    return f"/v2/projects/{pid}/events"


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "getEvents", resp)


def test_no_cursor_receives_only_live_events(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = setup(db_engine)
    add(db_engine, t, pid)
    box: list[uuid.UUID] = []
    thread = later(0.4, lambda: box.append(add(db_engine, t, pid)))
    resp = client.get(url(pid), headers=token(sub))
    thread.join()
    assert resp.status_code == 200
    conforms(client, resp)
    assert resp.headers["content-type"].startswith("text/event-stream")
    assert resp.headers["cache-control"] == "no-store"
    assert resp.headers["x-accel-buffering"] == "no"
    got = frames(resp.text)
    assert [f["id"] for f in got] == [str(box[0])]
    registry = get_registry()
    for f in got:
        assert f["data"]["eventId"] == f["id"]
        assert f["event"] == f["data"]["type"]
        assert registry.validate("event-envelope", f["data"]) == []
    assert '\ndata: {"' in resp.text and ", " not in resp.text.split("data: ")[1].split("\n")[0]


def test_replay_from_header_then_live(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = setup(db_engine)
    ids = [add(db_engine, t, pid) for _ in range(5)]
    sixth: list[uuid.UUID] = []
    thread = later(0.4, lambda: sixth.append(add(db_engine, t, pid)))
    headers = {**token(sub), "Last-Event-ID": str(ids[1])}
    resp = client.get(url(pid), headers=headers)
    thread.join()
    assert [f["id"] for f in frames(resp.text)] == [str(i) for i in [*ids[2:], sixth[0]]]


def test_after_event_id_query_matches_header(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = setup(db_engine)
    ids = [add(db_engine, t, pid) for _ in range(3)]
    resp = client.get(url(pid), params={"afterEventId": str(ids[0])}, headers=token(sub))
    assert [f["id"] for f in frames(resp.text)] == [str(i) for i in ids[1:]]
    same = client.get(
        url(pid),
        params={"afterEventId": str(ids[0])},
        headers={**token(sub), "Last-Event-ID": str(ids[0])},
    )
    assert same.status_code == 200
    assert [f["id"] for f in frames(same.text)] == [str(i) for i in ids[1:]]


def test_header_and_query_differing_is_400(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    resp = client.get(
        url(pid),
        params={"afterEventId": str(uuid.uuid4())},
        headers={**token(sub), "Last-Event-ID": str(uuid.uuid4())},
    )
    assert resp.status_code == 400
    assert resp.json()["code"] == "VALIDATION_FAILED"
    conforms(client, resp)


def test_malformed_cursor_is_400(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    resp = client.get(url(pid), headers={**token(sub), "Last-Event-ID": "nope"})
    assert resp.status_code == 400
    assert resp.json()["code"] == "VALIDATION_FAILED"


def test_unknown_and_foreign_project_cursor_is_410(client: TestClient, db_engine: Engine) -> None:
    t, p1, uid, sub = setup(db_engine)
    p2 = project(db_engine, t)
    member(db_engine, t, p2, uid, "VIEWER")
    foreign = add(db_engine, t, p2)
    for cursor in (uuid.uuid4(), foreign):
        resp = client.get(url(p1), headers={**token(sub), "Last-Event-ID": str(cursor)})
        assert resp.status_code == 410
        assert resp.json()["code"] == "EVENT_CURSOR_EXPIRED"
        assert resp.headers["content-type"].startswith("application/json")
        conforms(client, resp)


def test_replay_limit_exceeded_is_410(env: dict[str, str], db_engine: Engine) -> None:
    c = build(env, db_engine, NANOBIM_SSE_REPLAY_LIMIT="3")
    t, pid, _, sub = setup(db_engine)
    ids = [add(db_engine, t, pid) for _ in range(5)]
    over = c.get(url(pid), headers={**token(sub), "Last-Event-ID": str(ids[0])})
    assert over.status_code == 410
    exact = c.get(url(pid), headers={**token(sub), "Last-Event-ID": str(ids[1])})
    assert exact.status_code == 200
    assert len(frames(exact.text)) == 3


def test_other_project_events_never_appear(client: TestClient, db_engine: Engine) -> None:
    t, p1, uid, sub = setup(db_engine)
    p2 = project(db_engine, t)
    member(db_engine, t, p2, uid, "VIEWER")
    mine: list[uuid.UUID] = []

    def both() -> None:
        add(db_engine, t, p2)
        mine.append(add(db_engine, t, p1))
        add(db_engine, t, p2)

    thread = later(0.3, both)
    resp = client.get(url(p1), headers=token(sub))
    thread.join()
    got = frames(resp.text)
    assert [f["id"] for f in got] == [str(mine[0])]
    assert all(f["data"]["projectId"] == str(p1) for f in got)


def test_idle_stream_emits_ping(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    resp = client.get(url(pid), headers=token(sub))
    assert ": ping\n\n" in resp.text
    assert frames(resp.text) == []


def test_membership_revoked_ends_stream(env: dict[str, str], db_engine: Engine) -> None:
    c = build(env, db_engine, NANOBIM_SSE_MAX_STREAM_SECONDS="10")
    _, pid, uid, sub = setup(db_engine)

    def revoke() -> None:
        with db_engine.begin() as conn:
            conn.execute(
                text("UPDATE project_memberships SET active = false WHERE user_id = :u"),
                {"u": uid},
            )

    thread = later(0.3, revoke)
    start = time.monotonic()
    resp = c.get(url(pid), headers=token(sub))
    thread.join()
    assert resp.status_code == 200
    assert time.monotonic() - start < 2


def test_token_expiry_ends_stream(env: dict[str, str], db_engine: Engine) -> None:
    c = build(env, db_engine, NANOBIM_SSE_MAX_STREAM_SECONDS="10")
    _, pid, _, sub = setup(db_engine)
    claims = {"iss": ISSUER, "aud": AUDIENCE, "sub": sub, "exp": int(NOW.timestamp()) + 1}
    encoded = jwt.encode(claims, PRIVATE, algorithm="RS256", headers={"kid": "k1"})
    start = time.monotonic()
    resp = c.get(url(pid), headers={"Authorization": f"Bearer {encoded}"})
    assert resp.status_code == 200
    assert 0.8 < time.monotonic() - start < 3


def test_non_member_404_and_no_token_401(client: TestClient, db_engine: Engine) -> None:
    t, _, _, sub = setup(db_engine)
    other = project(db_engine, t)
    for resp, status in (
        (client.get(url(other), headers=token(sub)), 404),
        (client.get(url(other)), 401),
    ):
        assert resp.status_code == status
        conforms(client, resp)

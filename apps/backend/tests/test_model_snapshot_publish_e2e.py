"""Model snapshot publish lifecycle (create -> put x3 -> complete -> get) over the HTTP API."""

from __future__ import annotations

import uuid
from typing import Any

import httpx
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.domain.model_snapshots import compute_content_sha256
from tests.test_authorization import project, token
from tests.test_model_snapshots_create import World as SnapWorld
from tests.test_model_snapshots_create import assert_422, conforms, count, get, post
from tests.test_model_snapshots_create import client as client
from tests.test_model_snapshots_pages import complete, element, put
from tests.test_viewpoints_create import World as BaseWorld

SIZES = (200, 200, 50)


class World(SnapWorld):
    """A VIEWER member in a project with a bound model."""

    def __init__(self, engine: Engine) -> None:
        BaseWorld.__init__(self, engine, role="VIEWER")
        self.keys = {}


def viewer(engine: Engine) -> World:
    return World(engine)


def pages_of(sizes: tuple[int, ...] = SIZES) -> list[list[dict[str, Any]]]:
    out, n = [], 0
    for size in sizes:
        out.append([element(n + i) for i in range(size)])
        n += size
    return out


def create(client: TestClient, w: World, pages: list[list[dict[str, Any]]], **extra: Any) -> str:
    n = sum(len(p) for p in pages)
    fields: dict[str, Any] = {
        "pageCount": len(pages),
        "elementCount": n,
        "coverage": {"expected": n, "read": n, "unsupported": 0, "failed": 0},
        **extra,
    }
    resp = post(client, w.pid, w.sub, w.snap_body(w.binding_with_key(), **fields))
    assert resp.status_code == 201, resp.text
    conforms(client, "createModelSnapshot", resp)
    assert resp.json()["state"] == "RECEIVING"
    return str(resp.json()["id"])


def upload(client: TestClient, w: World, sid: str, pages: list[list[dict[str, Any]]]) -> None:
    for i, elements in enumerate(pages):
        resp = put(client, w, sid, i, elements)
        assert resp.status_code == 200, resp.text
        conforms(client, "putModelSnapshotPage", resp)
        assert resp.json()["receivedPages"] == i + 1


def publish(client: TestClient, w: World, pages: list[list[dict[str, Any]]], **extra: Any) -> str:
    sid = create(client, w, pages, **extra)
    upload(client, w, sid, pages)
    return sid


def fetch(client: TestClient, w: World, sid: str) -> httpx.Response:
    resp = get(client, w.pid, w.sub, sid)
    assert resp.status_code == 200, resp.text
    conforms(client, "getModelSnapshot", resp)
    return resp


def test_450_elements_publish_complete_with_stable_hash(
    client: TestClient, db_engine: Engine
) -> None:
    w = viewer(db_engine)
    pages = pages_of()
    assert [len(p) for p in pages] == [200, 200, 50]
    hashes = []
    snapshot_ids = []
    for _ in range(2):
        sid = publish(client, w, pages)
        snapshot_ids.append(sid)
        done = complete(client, w, sid)
        assert done.status_code == 200, done.text
        conforms(client, "completeModelSnapshot", done)
        assert done.json()["state"] == "COMPLETE"
        got = fetch(client, w, sid).json()
        assert got["state"] == "COMPLETE" and got["receivedPages"] == 3
        assert got["elementCount"] == 450
        hashes.append(got["contentSha256"])
    assert len(set(snapshot_ids)) == 2
    assert hashes[0] == hashes[1] == compute_content_sha256(pages)


def test_partial_declaration_ends_partial(client: TestClient, db_engine: Engine) -> None:
    w = viewer(db_engine)
    pages = pages_of((200, 200, 50))
    sid = publish(client, w, pages, state="PARTIAL")
    done = complete(client, w, sid)
    assert done.status_code == 200, done.text
    conforms(client, "completeModelSnapshot", done)
    assert done.json()["state"] == "PARTIAL"
    assert fetch(client, w, sid).json()["state"] == "PARTIAL"


def test_missing_page_complete_is_stale(client: TestClient, db_engine: Engine) -> None:
    w = viewer(db_engine)
    pages = pages_of()
    sid = create(client, w, pages)
    for i in (0, 2):
        uploaded = put(client, w, sid, i, pages[i])
        assert uploaded.status_code == 200, uploaded.text
        conforms(client, "putModelSnapshotPage", uploaded)
    resp = complete(client, w, sid)
    assert (resp.status_code, resp.json()["code"]) == (409, "SNAPSHOT_STALE")
    conforms(client, "completeModelSnapshot", resp)
    assert fetch(client, w, sid).json()["state"] == "RECEIVING"


def test_replayed_page_is_noop_and_different_body_conflicts(
    client: TestClient, db_engine: Engine
) -> None:
    w = viewer(db_engine)
    pages = pages_of()
    sid = create(client, w, pages)
    first = put(client, w, sid, 0, pages[0])
    assert first.status_code == 200, first.text
    conforms(client, "putModelSnapshotPage", first)
    assert first.json()["receivedPages"] == 1
    again = put(client, w, sid, 0, pages[0])
    assert again.status_code == 200, again.text
    conforms(client, "putModelSnapshotPage", again)
    assert again.json()["receivedPages"] == 1
    other = put(client, w, sid, 0, [element(9999)])
    assert (other.status_code, other.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")
    conforms(client, "putModelSnapshotPage", other)
    assert fetch(client, w, sid).json()["receivedPages"] == 1


def test_wrong_scope_hash_and_foreign_binding_are_422(
    client: TestClient, db_engine: Engine
) -> None:
    w = viewer(db_engine)
    payload = w.snap_body(w.binding_with_key())
    payload["scope"]["scopeHash"] = "0" * 64
    bad = post(client, w.pid, w.sub, payload)
    assert_422(bad, "/body/scope/scopeHash")
    conforms(client, "createModelSnapshot", bad)
    foreign = w.binding_with_key(project(db_engine, w.tenant))
    resp = post(client, w.pid, w.sub, w.snap_body(foreign))
    assert_422(resp, "/body/context")
    conforms(client, "createModelSnapshot", resp)
    assert count(db_engine, "SELECT count(*) FROM model_snapshots") == 0


def test_create_replay_with_same_key_is_one_snapshot(client: TestClient, db_engine: Engine) -> None:
    w = viewer(db_engine)
    payload = w.snap_body(w.binding_with_key())
    key = str(uuid.uuid4())
    first = post(client, w.pid, w.sub, payload, key)
    again = post(client, w.pid, w.sub, payload, key)
    assert first.status_code == again.status_code == 201
    conforms(client, "createModelSnapshot", first)
    conforms(client, "createModelSnapshot", again)
    assert again.json() == first.json()
    assert count(db_engine, "SELECT count(*) FROM model_snapshots") == 1


def test_viewer_lists_baseline_ruleset(client: TestClient, db_engine: Engine) -> None:
    w = viewer(db_engine)
    resp = client.get(f"/v2/projects/{w.pid}/ruleset-versions", headers=token(w.sub))
    assert resp.status_code == 200, resp.text
    conforms(client, "listRulesetVersions", resp)
    items = resp.json()["items"]
    assert len(items) == 1 and items[0]["source"] == "SYSTEM_BASELINE"

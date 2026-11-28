"""putModelSnapshotPage and completeModelSnapshot on real PostgreSQL."""

from __future__ import annotations

import logging
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.model_snapshots import create_model_snapshot, put_model_snapshot_page
from nanobim_backend.domain.model_snapshots import compute_content_sha256
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.leak_scan import columns_containing, log_text
from tests.test_authorization import member, project, token
from tests.test_model_snapshots_create import World, conforms, count, post
from tests.test_model_snapshots_create import client as client


def element(n: int, value: str = "v") -> dict[str, Any]:
    return {
        "uniqueId": f"uid-{n}",
        "documentKey": "doc",
        "linkInstancePath": [],
        "parameters": [{"parameterIdentity": "builtin:ALL_MODEL_MARK", "value": f"{value}{n}"}],
    }


def put(client: TestClient, w: World, sid: str, index: int, elements: list[Any]) -> httpx.Response:
    resp: httpx.Response = client.put(
        f"/v2/projects/{w.pid}/model-snapshots/{sid}/pages/{index}",
        json={"elements": elements},
        headers=token(w.sub),
    )
    return resp


def complete(
    client: TestClient, w: World, sid: str, key: str | None = None, content: bytes = b""
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/projects/{w.pid}/model-snapshots/{sid}/complete",
        content=content,
        headers={**token(w.sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def make(client: TestClient, w: World, pages: int = 3, per_page: int = 2, **extra: Any) -> str:
    n = pages * per_page
    fields: dict[str, Any] = {
        "pageCount": pages,
        "elementCount": n,
        "coverage": {"expected": n, "read": n, "unsupported": 0, "failed": 0},
        **extra,
    }
    body = w.snap_body(w.binding_with_key(), **fields)
    resp = post(client, w.pid, w.sub, body)
    assert resp.status_code == 201, resp.text
    return str(resp.json()["id"])


def page(i: int) -> list[Any]:
    return [element(i * 10), element(i * 10 + 1)]


def test_put_pages_then_complete(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w)
    for i in range(3):
        resp = put(client, w, sid, i, page(i))
        assert resp.status_code == 200, resp.text
        conforms(client, "putModelSnapshotPage", resp)
        assert resp.json()["receivedPages"] == i + 1
    resp = complete(client, w, sid)
    assert resp.status_code == 200, resp.text
    conforms(client, "completeModelSnapshot", resp)
    snap = resp.json()
    assert snap["state"] == "COMPLETE" and snap["completedAt"] is not None
    assert snap["contentSha256"] == compute_content_sha256([page(0), page(1), page(2)])


def test_partial_declaration_stays_partial(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w, pages=1, state="PARTIAL")
    put(client, w, sid, 0, page(0))
    assert complete(client, w, sid).json()["state"] == "PARTIAL"


def test_same_page_idempotent_by_content_and_conflict(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(db_engine)
    sid = make(client, w)
    assert put(client, w, sid, 0, page(0)).status_code == 200
    reordered = [dict(reversed(list(e.items()))) for e in page(0)]
    assert put(client, w, sid, 0, reordered).status_code == 200
    assert count(db_engine, "SELECT count(*) FROM model_snapshot_pages") == 1
    other = put(client, w, sid, 0, [element(99)])
    assert (other.status_code, other.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")


def test_page_bounds_and_after_complete(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w, pages=1, per_page=2)
    stale = put(client, w, sid, 1, page(1))
    assert (stale.status_code, stale.json()["code"]) == (409, "SNAPSHOT_STALE")
    assert put(client, w, sid, 0, page(0)).status_code == 200
    assert complete(client, w, sid).status_code == 200
    again = put(client, w, sid, 0, page(0))
    assert again.status_code == 200 and again.json()["state"] == "COMPLETE"
    diff = put(client, w, sid, 0, [element(5)])
    assert (diff.status_code, diff.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")
    sid2 = make(client, w, pages=2, per_page=1)
    put(client, w, sid2, 0, [element(1)])
    put(client, w, sid2, 1, [element(2)])
    assert complete(client, w, sid2).status_code == 200
    late = put(client, w, sid2, 2, [element(3)])
    assert (late.status_code, late.json()["code"]) == (409, "SNAPSHOT_STALE")


def test_put_validation_and_unknown(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w)
    assert put(client, w, sid, 1000, []).status_code == 422
    bad = client.put(
        f"/v2/projects/{w.pid}/model-snapshots/{sid}/pages/0",
        json={"nope": 1},
        headers=token(w.sub),
    )
    assert bad.status_code == 422
    assert put(client, w, str(uuid.uuid4()), 0, []).status_code == 404


def test_put_overlong_page_index_is_validation_error(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w)
    resp = client.put(
        f"/v2/projects/{w.pid}/model-snapshots/{sid}/pages/" + "9" * 5000,
        json={"elements": []},
        headers=token(w.sub),
    )
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert resp.json()["fieldErrors"][0]["path"] == "/path/pageIndex"
    assert count(db_engine, "SELECT count(*) FROM model_snapshot_pages") == 0


def test_complete_incomplete_is_stale(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w)
    put(client, w, sid, 0, page(0))
    resp = complete(client, w, sid)
    assert (resp.status_code, resp.json()["code"]) == (409, "SNAPSHOT_STALE")
    sid2 = make(client, w, pages=1, per_page=2)
    put(client, w, sid2, 0, [element(1)])
    resp = complete(client, w, sid2)
    assert (resp.status_code, resp.json()["code"]) == (409, "SNAPSHOT_STALE")
    assert count(db_engine, "SELECT count(*) FROM model_snapshots WHERE state = 'RECEIVING'") == 2
    assert (
        count(db_engine, "SELECT count(*) FROM audit_records WHERE action LIKE '%completed'") == 0
    )


def test_complete_twice_one_audit_and_key_replay(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w, pages=1)
    put(client, w, sid, 0, page(0))
    key = str(uuid.uuid4())
    first = complete(client, w, sid, key)
    assert complete(client, w, sid, key).json() == first.json()
    assert complete(client, w, sid).json() == first.json()
    assert (
        count(
            db_engine,
            "SELECT count(*) FROM audit_records WHERE action = 'model_snapshot.completed'",
        )
        == 1
    )


def test_complete_requires_key_and_empty_body(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w, pages=1)
    nokey = client.post(
        f"/v2/projects/{w.pid}/model-snapshots/{sid}/complete", headers=token(w.sub)
    )
    assert nokey.status_code == 400
    assert complete(client, w, sid, content=b"{}").status_code == 422


@pytest.mark.parametrize("foreign_scope", ["project", "tenant"])
def test_put_and_complete_hide_foreign_snapshot(
    client: TestClient, db_engine: Engine, foreign_scope: str
) -> None:
    caller = World(db_engine)
    if foreign_scope == "tenant":
        owner = World(db_engine)
        scope = ProjectScope(owner.tenant, owner.pid, owner.uid, frozenset())
        payload = owner.snap_body(owner.binding_with_key())
        with SqlUnitOfWork(db_engine) as uow:
            row = create_model_snapshot(uow, scope, payload, uuid.uuid4())
            put_model_snapshot_page(uow, scope, row.id, 0, page(0))
        sid = str(row.id)
    else:
        sid = make(client, caller, pages=1)
        assert put(client, caller, sid, 0, page(0)).status_code == 200
        caller.pid = project(db_engine, caller.tenant)
        member(db_engine, caller.tenant, caller.pid, caller.uid, "REVIEWER")
    for resp in (put(client, caller, sid, 0, page(0)), complete(client, caller, sid)):
        assert (resp.status_code, resp.json()["code"]) == (404, "NOT_FOUND")
    assert count(db_engine, "SELECT count(*) FROM model_snapshots WHERE state = 'RECEIVING'") == 1
    assert count(db_engine, "SELECT count(*) FROM model_snapshot_pages") == 1
    assert (
        count(
            db_engine,
            "SELECT count(*) FROM audit_records WHERE action = 'model_snapshot.completed'",
        )
        == 0
    )


def test_concurrent_conflicting_puts(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w)
    with ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(put, client, w, sid, 0, [element(n)]) for n in (1, 2)]
        codes = sorted(f.result().status_code for f in futures)
    assert codes == [200, 409]
    assert count(db_engine, "SELECT count(*) FROM model_snapshot_pages") == 1


def test_concurrent_put_and_complete_hash_covers_stored_pages(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(db_engine)
    sid = make(client, w, pages=1, per_page=2)
    with ThreadPoolExecutor(2) as pool:
        p = pool.submit(put, client, w, sid, 0, page(0))
        c = pool.submit(complete, client, w, sid)
        presp, cresp = p.result(), c.result()
    assert presp.status_code == 200
    assert cresp.status_code in (200, 409)
    if cresp.status_code == 200:
        assert cresp.json()["contentSha256"] == compute_content_sha256([page(0)])
    else:
        assert cresp.json()["code"] == "SNAPSHOT_STALE"
        assert complete(client, w, sid).status_code == 200


def test_no_element_value_in_logs_or_audit(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    w = World(db_engine)
    sid = make(client, w, pages=1)
    sentinel = "sentinel-val-" + uuid.uuid4().hex
    put(client, w, sid, 0, [element(1, sentinel), element(2, sentinel)])
    assert complete(client, w, sid).status_code == 200
    assert sentinel not in log_text(caplog.records)
    found = {(t, c) for t, c, _ in columns_containing(db_engine, [sentinel])}
    assert ("audit_records", "reason") not in found
    assert found <= {("model_snapshot_pages", "elements"), ("idempotency_records", "response_body")}


def _bad(client: TestClient, db_engine: Engine, **extra: Any) -> None:
    w = World(db_engine)
    resp = post(client, w.pid, w.sub, w.snap_body(w.binding_with_key(), **extra))
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert [f["path"] for f in resp.json()["fieldErrors"]] == ["/body/state"]
    assert count(db_engine, "SELECT count(*) FROM model_snapshots") == 0


def test_create_complete_epoch_changed(client: TestClient, db_engine: Engine) -> None:
    _bad(client, db_engine, epochStart=1, epochEnd=2)


def test_create_complete_failed(client: TestClient, db_engine: Engine) -> None:
    _bad(client, db_engine, coverage={"expected": 2, "read": 2, "unsupported": 0, "failed": 1})


def test_create_complete_unsupported(client: TestClient, db_engine: Engine) -> None:
    _bad(client, db_engine, coverage={"expected": 2, "read": 2, "unsupported": 1, "failed": 0})


def test_create_complete_read_below_expected(client: TestClient, db_engine: Engine) -> None:
    _bad(client, db_engine, coverage={"expected": 3, "read": 2, "unsupported": 0, "failed": 0})


def test_create_complete_read_not_element_count(client: TestClient, db_engine: Engine) -> None:
    _bad(
        client,
        db_engine,
        elementCount=3,
        coverage={"expected": 2, "read": 2, "unsupported": 0, "failed": 0},
    )


def test_partial_inconsistent_accepted_and_stays_partial(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(db_engine)
    sid = make(
        client,
        w,
        pages=1,
        state="PARTIAL",
        epochEnd=3,
        coverage={"expected": 5, "read": 2, "unsupported": 0, "failed": 1},
    )
    put(client, w, sid, 0, page(0))
    resp = complete(client, w, sid)
    assert resp.status_code == 200 and resp.json()["state"] == "PARTIAL"


def test_complete_rechecks_stored_declaration(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    sid = make(client, w, pages=1)
    put(client, w, sid, 0, page(0))
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE model_snapshots SET epoch_end = epoch_start + 1 WHERE id = :i"),
            {"i": sid},
        )
    resp = complete(client, w, sid)
    assert (resp.status_code, resp.json()["code"]) == (409, "SNAPSHOT_STALE")
    assert count(db_engine, "SELECT count(*) FROM model_snapshots WHERE state = 'RECEIVING'") == 1
    assert (
        count(db_engine, "SELECT count(*) FROM audit_records WHERE action LIKE '%completed'") == 0
    )

"""getCheckRun, listCheckRuns and listFindings on real PostgreSQL."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.app.checks import to_public_finding
from nanobim_backend.app.ports import CheckFindingRow, JsonValue
from nanobim_backend.domain import capabilities as caps
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import member, project, token, user
from tests.test_check_runs_repo import Ctx
from tests.test_checks_start import World, start
from tests.test_model_snapshots_create import client as client
from tests.test_model_snapshots_create import conforms

COVERAGE: JsonValue = {
    "elements": {"expected": 3, "read": 3, "unsupported": 0, "failed": 0},
    "rules": {"rules": 1, "evaluatedRows": 3, "notEvaluatedRows": 0},
}
SUMMARIES: JsonValue = [
    {
        "ruleVersionId": "00000000-0000-4000-8000-0000000005a1",
        "ruleId": "mark-bat-buoc",
        "title": "Mark",
        "severity": "HIGH",
        "pass": 1,
        "fail": 2,
        "notApplicable": 0,
        "notEvaluated": 0,
    }
]


def new_run(client: TestClient, w: World, snap: dict[str, Any]) -> str:
    resp = start(client, w.pid, w.sub, w.check_body(snap))
    assert resp.status_code == 202, resp.text
    return str(resp.json()["jobId"])


def finish(w: World, run_id: str, state: str = "SUCCEEDED", count: int = 0) -> None:
    with SqlUnitOfWork(w.engine) as uow:
        assert uow.check_runs.set_results(
            w.tenant,
            w.pid,
            uuid.UUID(run_id),
            COVERAGE,
            SUMMARIES,
            count,
            datetime(2026, 11, 28, 8, 0, 12, tzinfo=UTC),
        )
    with w.engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = :s WHERE id = :i"), {"s": state, "i": run_id})


def add_findings(w: World, run_id: str, n: int) -> None:
    rows = [
        CheckFindingRow(
            tenant_id=w.tenant,
            project_id=w.pid,
            run_id=uuid.UUID(run_id),
            ordinal=i,
            id=uuid.uuid4(),
            rule_version_id=uuid.UUID("00000000-0000-4000-8000-0000000005a1"),
            rule_id="mark-bat-buoc" if i % 2 else "mark-khong-trung",
            rule_version=1,
            status="FAIL" if i % 3 else "NOT_EVALUATED",
            severity="HIGH",
            element_unique_id=f"el_{i}" if i != 4 else "el%4",
            document_key="K1",
            actual=None if i % 3 == 0 else f"v{i}",
            expected="REQUIRED",
            reason="PARAMETER_ABSENT" if i % 3 == 0 else None,
            related_unique_ids=[],
            fingerprint="f" * 64,
        )
        for i in range(1, n + 1)
    ]
    with SqlUnitOfWork(w.engine) as uow:
        uow.check_runs.insert_findings_bulk(rows)


def get(
    client: TestClient, w: World, path: str, sub: str | None = None, **q: Any
) -> httpx.Response:
    resp: httpx.Response = client.get(
        f"/v2/projects/{w.pid}/checks{path}", params=q, headers=token(sub or w.sub)
    )
    return resp


def test_get_queued_succeeded_and_partial(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    snap = w.snapshot(client)
    queued, ok, partial = (new_run(client, w, snap) for _ in range(3))
    finish(w, ok, "SUCCEEDED", 2)
    finish(w, partial, "PARTIAL", 2)
    resp = get(client, w, f"/{queued}")
    conforms(client, "getCheckRun", resp)
    body = resp.json()
    assert body["state"] == "QUEUED" and body["completedAt"] is None
    assert body["coverage"] is None and body["findingCount"] is None
    for rid, state in ((ok, "SUCCEEDED"), (partial, "PARTIAL")):
        resp = get(client, w, f"/{rid}")
        conforms(client, "getCheckRun", resp)
        assert resp.json()["state"] == state
        assert resp.json()["completedAt"] == "2026-11-28T08:00:12.000000Z"
        assert resp.json()["coverage"] == COVERAGE


def test_list_runs_pages_newest_first_with_filter(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    snap, other = w.snapshot(client), w.snapshot(client)
    ids = [new_run(client, w, snap if i < 40 else other) for i in range(45)]
    with db_engine.begin() as conn:
        # Equal createdAt across groups of five: the id tiebreak must keep paging stable.
        conn.execute(
            text(
                "UPDATE check_runs SET created_at = '2026-11-01T00:00:00Z'::timestamptz "
                "+ (floor((:n - :i) / 5) || ' hours')::interval WHERE id = :id"
            ),
            [{"n": 44, "i": i, "id": rid} for i, rid in enumerate(ids)],
        )
    seen: list[str] = []
    sizes: list[int] = []
    cursor: str | None = None
    while True:
        params: dict[str, Any] = {"limit": 20}
        if cursor:
            params["cursor"] = cursor
        resp = get(client, w, "", **params)
        conforms(client, "listCheckRuns", resp)
        body = resp.json()
        sizes.append(len(body["items"]))
        seen += [i["id"] for i in body["items"]]
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert sizes == [20, 20, 5] and sorted(seen) == sorted(ids) and len(set(seen)) == 45
    keys = [(i["createdAt"], i["id"]) for i in (get(client, w, "", limit=100).json()["items"])]
    assert keys == sorted(keys, reverse=True)
    only = get(client, w, "", snapshotId=other["id"]).json()
    assert len(only["items"]) == 5 and {i["snapshotId"] for i in only["items"]} == {other["id"]}
    assert get(client, w, "", snapshotId="nope").json()["fieldErrors"][0]["path"] == (
        "/query/snapshotId"
    )
    first = get(client, w, "", limit=1).json()["nextCursor"]
    for bad in (
        get(client, w, "", limit=1, cursor=first, snapshotId=other["id"]),
        get(client, w, "", limit=1, cursor=first + "x"),
    ):
        assert bad.status_code == 422 and bad.json()["code"] == "CURSOR_INVALID"
        assert [f["path"] for f in bad.json()["fieldErrors"]] == ["/query/cursor"]
    assert get(client, w, "", limit=1, cursor=first).status_code == 200


def test_list_findings_paging_filters_and_shape(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    snap = w.snapshot(client)
    run = new_run(client, w, snap)
    add_findings(w, run, 12)
    finish(w, run, "PARTIAL", 12)
    path = f"/{run}/findings"
    pages: list[list[int]] = []
    cursor: str | None = None
    while True:
        resp = get(client, w, path, limit=5, **({"cursor": cursor} if cursor else {}))
        conforms(client, "listFindings", resp)
        body = resp.json()
        pages.append(
            [
                int(i["elementUniqueId"].replace("el_", "0").replace("el%4", "4"))
                for i in body["items"]
            ]
        )
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert [len(p) for p in pages] == [5, 5, 2]
    assert [ordinal for page in pages for ordinal in page] == list(range(1, 13))
    item = get(client, w, path, limit=1).json()["items"][0]
    assert item["evidenceRevisionIds"] == [] and item["issueId"] is None
    assert item["snapshotId"] == snap["id"] and "sourceRevisionId" not in item
    only = get(client, w, path, status="NOT_EVALUATED").json()["items"]
    assert [i["status"] for i in only] == ["NOT_EVALUATED"] * 4
    assert [i["elementUniqueId"] for i in get(client, w, path, q="%").json()["items"]] == ["el%4"]
    assert len(get(client, w, path, q="el_1").json()["items"]) == 4  # el_1, el_10..el_12
    assert len(get(client, w, path, q="khong-trung").json()["items"]) == 6
    cur = get(client, w, path, limit=1, status="FAIL").json()["nextCursor"]
    assert get(client, w, path, limit=1, status="FAIL", cursor=cur).status_code == 200
    for bad in (
        get(client, w, path, limit=1, status="NOT_EVALUATED", cursor=cur),
        get(client, w, path, limit=1, status="FAIL", q="x", cursor=cur),
        get(client, w, path, limit=1, status="FAIL", cursor=cur[:-2] + "AA"),
    ):
        assert bad.status_code == 422 and bad.json()["code"] == "CURSOR_INVALID"
        assert [f["path"] for f in bad.json()["fieldErrors"]] == ["/query/cursor"]
    other = new_run(client, w, snap)
    add_findings(w, other, 12)
    crossed = get(client, w, f"/{other}/findings", limit=1, status="FAIL", cursor=cur)
    assert crossed.status_code == 422 and crossed.json()["code"] == "CURSOR_INVALID"
    assert [f["path"] for f in crossed.json()["fieldErrors"]] == ["/query/cursor"]
    assert get(client, w, path, q="x" * 200).status_code == 200


@pytest.mark.parametrize(
    ("params", "path"),
    [
        ({"discipline": "ARC"}, "/query/discipline"),
        ({"status": "PASS"}, "/query/status"),
        ({"limit": "0"}, "/query/limit"),
        ({"limit": "101"}, "/query/limit"),
        ({"q": "x" * 201}, "/query/q"),
    ],
)
def test_findings_bad_query(
    client: TestClient, db_engine: Engine, params: dict[str, str], path: str
) -> None:
    w = World(db_engine)
    run = new_run(client, w, w.snapshot(client))
    resp = get(client, w, f"/{run}/findings", **params)
    assert resp.status_code == 422 and resp.json()["code"] == "VALIDATION_FAILED"
    assert [f["path"] for f in resp.json()["fieldErrors"]] == [path]
    if path == "/query/limit":
        assert get(client, w, "", **params).status_code == 422


def test_scope_authorization_and_archive(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    w = World(db_engine)
    run = new_run(client, w, w.snapshot(client))
    other_pid = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other_pid, w.uid, "ENGINEER")
    other_snap = w.snapshot(client, other_pid)
    resp = start(client, other_pid, w.sub, w.check_body(other_snap))
    assert resp.status_code == 202, resp.text
    other_run = resp.json()["jobId"]
    for p in (f"/{other_run}", f"/{other_run}/findings", f"/{uuid.uuid4()}", "/not-a-uuid"):
        resp = get(client, w, p)
        assert resp.status_code == 404 and resp.json()["code"] == "NOT_FOUND", p
    _, stranger = user(db_engine, w.tenant)
    assert get(client, w, f"/{run}", stranger).status_code == 404
    uid, sub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.pid, uid, "VIEWER")
    monkeypatch.setattr(
        caps,
        "ROLE_CAPABILITIES",
        {**caps.ROLE_CAPABILITIES, "VIEWER": frozenset({caps.PROJECT_READ})},
    )
    for p in ("", f"/{run}", f"/{run}/findings"):
        assert get(client, w, p, sub).status_code == 403
    monkeypatch.undo()
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": w.pid})
    for p in ("", f"/{run}", f"/{run}/findings"):
        assert get(client, w, p).status_code == 200


def test_foreign_tenant_runs_and_findings_are_hidden(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    own_run = new_run(client, w, w.snapshot(client))
    foreign = Ctx(db_engine)
    run, _ = foreign.setup()
    foreign.put_findings(foreign.finding(run, 1))
    for path in (f"/{run.id}", f"/{run.id}/findings"):
        resp = get(client, w, path)
        assert resp.status_code == 404 and resp.json()["code"] == "NOT_FOUND"
    for path in ("", f"/{run.id}", f"/{run.id}/findings"):
        resp = client.get(f"/v2/projects/{foreign.project}/checks{path}", headers=token(w.sub))
        assert resp.status_code == 404 and resp.json()["code"] == "NOT_FOUND"
    assert [item["id"] for item in get(client, w, "").json()["items"]] == [own_run]
    assert get(client, w, "", snapshotId=str(run.snapshot_id)).json()["items"] == []


def test_public_finding_never_exposes_fingerprint() -> None:
    row = CheckFindingRow(
        tenant_id=uuid.uuid4(),
        project_id=uuid.uuid4(),
        run_id=uuid.uuid4(),
        ordinal=1,
        id=uuid.uuid4(),
        rule_version_id=uuid.uuid4(),
        rule_id="r",
        rule_version=1,
        status="FAIL",
        severity="HIGH",
        element_unique_id="e",
        document_key="K1",
        actual=None,
        expected="REQUIRED",
        reason=None,
        related_unique_ids=[],
        fingerprint="f" * 64,
    )
    public = to_public_finding(row, uuid.uuid4())
    assert not any("fingerprint" in k.lower() for k in public)
    assert "f" * 64 not in str(public)

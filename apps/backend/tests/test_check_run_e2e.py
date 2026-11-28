"""Snapshot publish -> startCheck -> worker -> check run, findings and cancel over the HTTP API."""

from __future__ import annotations

import uuid
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.domain.etag import make_etag
from nanobim_backend.domain.rules.evaluate import SnapshotState, evaluate_ruleset
from nanobim_backend.domain.rules.findings import Finding, map_findings
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.handlers import HandlerDeps, build_handler_registry
from nanobim_backend.worker.runner import JobRunner
from tests.test_authorization import token
from tests.test_model_snapshot_publish_e2e import World, fetch, publish, viewer
from tests.test_model_snapshots_create import client as client
from tests.test_model_snapshots_create import conforms
from tests.test_model_snapshots_pages import complete
from tests.test_source_scan import Allow, SpyStore

MARK = "builtin:ALL_MODEL_MARK"
FIELDS = [MARK, "shared:b"]


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    # Jobs survive tenant cleanup; the global claim loop must not pick up earlier tests' jobs.
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def el(n: int, mark: str | None) -> dict[str, Any]:
    params = [] if mark is None else [{"parameterIdentity": MARK, "value": mark}]
    return {
        "uniqueId": f"uid-{n}",
        "documentKey": "doc",
        "linkInstancePath": [],
        "parameters": params,
    }


def pages() -> list[list[dict[str, Any]]]:
    marks: list[str | None] = [None, "AB-1", "AB-1", "", "OK-7", "bad mark!", "AB-1", "OK-8"]
    out = [[el(i, marks[i % len(marks)]) for i in range(n, n + 4)] for n in (0, 4, 8)]
    return out


def start(
    client: TestClient, w: World, sid: str, ruleset: str, key: str | None = None
) -> httpx.Response:
    snap = fetch(client, w, sid).json()
    resp: httpx.Response = client.post(
        f"/v2/projects/{w.pid}/checks",
        json={
            "kind": "MODEL",
            "snapshotId": sid,
            "scope": snap["scope"],
            "rulesetVersionId": ruleset,
        },
        headers={**token(w.sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    assert resp.status_code == 202, resp.text
    conforms(client, "startCheck", resp)
    assert resp.headers["Location"] == f"/v2/projects/{w.pid}/jobs/{resp.json()['jobId']}"
    return resp


def seal(client: TestClient, w: World, sid: str) -> httpx.Response:
    resp = complete(client, w, sid)
    assert resp.status_code == 200, resp.text
    conforms(client, "completeModelSnapshot", resp)
    return resp


def ruleset(client: TestClient, w: World) -> dict[str, Any]:
    resp = client.get(f"/v2/projects/{w.pid}/ruleset-versions", headers=token(w.sub))
    assert resp.status_code == 200, resp.text
    conforms(client, "listRulesetVersions", resp)
    first: dict[str, Any] = resp.json()["items"][0]
    return first


def work(engine: Engine, settings: Settings) -> bool:
    def factory() -> SqlUnitOfWork:
        return SqlUnitOfWork(engine)

    registry = build_handler_registry(HandlerDeps(settings, SpyStore(), factory))
    return JobRunner(factory, settings, Allow()).run_once(registry)


def job(client: TestClient, w: World, jid: str) -> httpx.Response:
    resp: httpx.Response = client.get(f"/v2/projects/{w.pid}/jobs/{jid}", headers=token(w.sub))
    assert resp.status_code == 200, resp.text
    conforms(client, "getJob", resp)
    return resp


def api_findings(client: TestClient, w: World, jid: str, limit: int) -> list[list[dict[str, Any]]]:
    out: list[list[dict[str, Any]]] = []
    cursor: str | None = None
    while True:
        params: dict[str, Any] = {"limit": limit, **({"cursor": cursor} if cursor else {})}
        resp = client.get(
            f"/v2/projects/{w.pid}/checks/{jid}/findings", params=params, headers=token(w.sub)
        )
        assert resp.status_code == 200, resp.text
        conforms(client, "listFindings", resp)
        out.append(resp.json()["items"])
        cursor = resp.json()["nextCursor"]
        if cursor is None:
            return out


def expected_rows(
    rs: dict[str, Any], state: SnapshotState, elements: list[dict[str, Any]], jid: str
) -> list[Finding]:
    n = len(elements)
    result = evaluate_ruleset(
        {"rules": rs["rules"]},
        state,
        FIELDS,
        {"expected": n, "read": n, "unsupported": 0, "failed": 0},
        elements,
    )
    versions = {(str(r["ruleId"]), int(r["version"])): str(r["ruleVersionId"]) for r in rs["rules"]}
    return map_findings(result.rows, uuid.UUID(jid), versions)


def assert_findings_equal_engine(
    db_engine: Engine, jid: str, items: list[dict[str, Any]], want: list[Finding]
) -> None:
    assert [
        (i["id"], i["ruleId"], i["status"], i["elementUniqueId"], i["expected"]) for i in items
    ] == [
        (str(f["id"]), f["rule_id"], f["status"], f["element_unique_id"], f["expected"])
        for f in want
    ]
    with db_engine.begin() as conn:
        rows = conn.execute(
            text("SELECT id, ordinal FROM check_findings WHERE run_id = :r ORDER BY ordinal"),
            {"r": jid},
        ).all()
    assert [(str(r.id), int(r.ordinal)) for r in rows] == [
        (str(f["id"]), f["ordinal"]) for f in want
    ]


def test_complete_snapshot_findings_equal_engine(
    client: TestClient, db_engine: Engine, settings: Settings
) -> None:
    w = viewer(db_engine)
    data = pages()
    sid = publish(
        client, w, data, coverage={"expected": 12, "read": 12, "unsupported": 0, "failed": 0}
    )
    assert seal(client, w, sid).json()["state"] == "COMPLETE"
    rs = ruleset(client, w)
    started = start(client, w, sid, rs["id"])
    jid = started.json()["jobId"]
    assert job(client, w, jid).json()["state"] == "QUEUED"
    assert work(db_engine, settings)
    assert job(client, w, jid).json()["state"] == "SUCCEEDED"

    run = client.get(f"/v2/projects/{w.pid}/checks/{jid}", headers=token(w.sub))
    assert run.status_code == 200, run.text
    conforms(client, "getCheckRun", run)
    body = run.json()
    elements = [e for p in data for e in p]
    n = len(elements)
    engine = evaluate_ruleset(
        {"rules": rs["rules"]},
        "COMPLETE",
        FIELDS,
        {"expected": n, "read": n, "unsupported": 0, "failed": 0},
        elements,
    )
    want = expected_rows(rs, "COMPLETE", elements, jid)
    assert body["state"] == "SUCCEEDED" and body["findingCount"] == len(want) > 0
    assert body["coverage"]["elements"] == engine.coverage["elements"]
    assert body["coverage"]["rules"] == {
        "rules": engine.coverage["rules"]["rules"],
        "evaluatedRows": engine.coverage["rules"]["evaluated_rows"],
        "notEvaluatedRows": engine.coverage["rules"]["not_evaluated_rows"],
    }
    assert [
        (s["ruleId"], s["pass"], s["fail"], s["notApplicable"], s["notEvaluated"])
        for s in body["ruleSummaries"]
    ] == [
        (
            s["rule_id"],
            s["counts"]["PASS"],
            s["counts"]["FAIL"],
            s["counts"]["NOT_APPLICABLE"],
            s["counts"]["NOT_EVALUATED"],
        )
        for s in engine.summary
    ]

    limit = max(1, (len(want) + 1) // 2)
    paged = api_findings(client, w, jid, limit)
    assert len(paged) >= 2
    items = [i for page in paged for i in page]
    assert_findings_equal_engine(db_engine, jid, items, want)


def test_partial_snapshot_ends_partial_with_not_evaluated(
    client: TestClient, db_engine: Engine, settings: Settings
) -> None:
    w = viewer(db_engine)
    data = pages()
    sid = publish(client, w, data, state="PARTIAL")
    assert seal(client, w, sid).json()["state"] == "PARTIAL"
    rs = ruleset(client, w)
    jid = start(client, w, sid, rs["id"]).json()["jobId"]
    assert work(db_engine, settings)
    assert job(client, w, jid).json()["state"] == "PARTIAL"
    run = client.get(f"/v2/projects/{w.pid}/checks/{jid}", headers=token(w.sub))
    assert run.status_code == 200, run.text
    conforms(client, "getCheckRun", run)
    assert run.json()["state"] == "PARTIAL" and run.json()["completedAt"] is not None
    items = [i for page in api_findings(client, w, jid, 5) for i in page]
    assert "NOT_EVALUATED" in {i["status"] for i in items}
    want = expected_rows(rs, "PARTIAL", [e for p in data for e in p], jid)
    assert_findings_equal_engine(db_engine, jid, items, want)


def test_replayed_start_is_one_job_and_one_run(client: TestClient, db_engine: Engine) -> None:
    w = viewer(db_engine)
    sid = publish(client, w, pages())
    assert seal(client, w, sid).json()["state"] == "COMPLETE"
    rs = ruleset(client, w)
    key = str(uuid.uuid4())
    first = start(client, w, sid, rs["id"], key)
    again = start(client, w, sid, rs["id"], key)
    assert first.status_code == again.status_code == 202
    conforms(client, "startCheck", again)
    assert again.json() == first.json()
    listed = client.get(f"/v2/projects/{w.pid}/checks", headers=token(w.sub))
    assert listed.status_code == 200, listed.text
    conforms(client, "listCheckRuns", listed)
    assert [i["id"] for i in listed.json()["items"]] == [first.json()["jobId"]]


def test_cancel_before_worker_runs_leaves_no_results(
    client: TestClient, db_engine: Engine, settings: Settings
) -> None:
    w = viewer(db_engine)
    sid = publish(client, w, pages())
    assert seal(client, w, sid).json()["state"] == "COMPLETE"
    rs = ruleset(client, w)
    jid = start(client, w, sid, rs["id"]).json()["jobId"]
    # The VIEWER fixture cannot cancel; promote the member as the cancel route needs MEMBER_WRITE.
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET roles = ARRAY['ENGINEER'] WHERE user_id = :u"),
            {"u": w.uid},
        )
    resp = client.post(
        f"/v2/projects/{w.pid}/jobs/{jid}/cancel",
        json={"reason": "stop"},
        headers={
            **token(w.sub),
            "Idempotency-Key": str(uuid.uuid4()),
            "If-Match": make_etag("job", jid, 1),
        },
    )
    assert resp.status_code == 202, resp.text
    conforms(client, "cancelJob", resp)
    assert job(client, w, jid).json()["state"] == "CANCELLED"
    assert not work(db_engine, settings)
    assert job(client, w, jid).json()["state"] == "CANCELLED"
    assert api_findings(client, w, jid, 5) == [[]]
    run = client.get(f"/v2/projects/{w.pid}/checks/{jid}", headers=token(w.sub))
    assert run.status_code == 200, run.text
    conforms(client, "getCheckRun", run)
    body = run.json()
    assert body["state"] == "CANCELLED"
    assert (body["coverage"], body["ruleSummaries"], body["findingCount"], body["completedAt"]) == (
        None,
        None,
        None,
        None,
    )

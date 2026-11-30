"""Check finding -> issue -> rescans -> linkage and status over the HTTP API (TC2-ISSUE-08-N/P)."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.domain.model_snapshots import compute_scope_hash
from nanobim_backend.infra.config import Settings
from tests.test_authorization import member, token, user
from tests.test_check_run_e2e import (
    FIELDS,
    _no_queued_jobs,  # noqa: F401  (autouse fixture)
    api_findings,
    el,
    job,
    ruleset,
    seal,
    start,
    work,
)
from tests.test_issues_create import post as post_issue
from tests.test_model_snapshot_publish_e2e import World, upload, viewer
from tests.test_model_snapshots_create import client as client
from tests.test_model_snapshots_create import conforms
from tests.test_model_snapshots_create import post as post_snapshot

E1 = "uid-0"
BAD = "bad mark!"
GOOD = ["OK-7", "OK-8", "AB-1"]


def pages(first: str, skip_e1: bool = False) -> list[list[dict[str, Any]]]:
    """E1 is element 0, with the given mark; every other element carries a valid mark."""
    marks = [first, *[GOOD[i % 3] for i in range(1, 12)]]
    elements = [el(i, marks[i]) for i in range(12) if not (skip_e1 and i == 0)]
    return [elements[i : i + 4] for i in range(0, len(elements), 4)]


def snapshot(
    client: TestClient,
    w: World,
    binding: uuid.UUID,
    data: list[list[dict[str, Any]]],
    refs: list[str] | None = None,
    **extra: Any,
) -> str:
    n = sum(len(p) for p in data)
    fields: dict[str, Any] = {
        "pageCount": len(data),
        "elementCount": n,
        "coverage": {"expected": n, "read": n, "unsupported": 0, "failed": 0},
        **extra,
    }
    body = w.snap_body(binding, **fields)
    if refs is not None:
        body["scope"] = {
            "kind": "EXPLICIT_IDS",
            "elementRefs": refs,
            "includeLinks": False,
            "scopeHash": compute_scope_hash("EXPLICIT_IDS", refs, None, False, FIELDS),
        }
    resp = post_snapshot(client, w.pid, w.sub, body)
    assert resp.status_code == 201, resp.text
    conforms(client, "createModelSnapshot", resp)
    sid = str(resp.json()["id"])
    upload(client, w, sid, data)
    return sid


def check(
    client: TestClient, engine: Engine, settings: Settings, w: World, sid: str, rs: str
) -> str:
    jid = start(client, w, sid, rs).json()["jobId"]
    assert work(engine, settings)
    assert job(client, w, jid).json()["state"] in ("SUCCEEDED", "PARTIAL")
    return str(jid)


def finding_status(client: TestClient, w: World, issue_id: str) -> dict[str, Any]:
    resp = client.get(
        f"/v2/projects/{w.pid}/issues/{issue_id}/finding-status", headers=token(w.sub)
    )
    assert resp.status_code == 200, resp.text
    conforms(client, "getIssueFindingStatus", resp)
    body: dict[str, Any] = resp.json()
    return body


def issue_state(engine: Engine, issue_id: str) -> tuple[str, int, int]:
    with engine.begin() as conn:
        row = conn.execute(
            text("SELECT status, revision FROM issues WHERE id = :i"), {"i": issue_id}
        ).one()
        events: Any = conn.execute(
            text("SELECT count(*) FROM events WHERE payload->>'issueId' = :i"), {"i": issue_id}
        ).scalar_one()
    return str(row.status), int(row.revision), int(events)


def e1_row(client: TestClient, w: World, jid: str) -> dict[str, Any]:
    rows = [
        i
        for page in api_findings(client, w, jid, 50)
        for i in page
        if i["elementUniqueId"] == E1 and i["status"] == "FAIL"
    ]
    assert len(rows) == 1
    return rows[0]


def test_finding_issue_follows_rescans_to_status(
    client: TestClient, db_engine: Engine, settings: Settings
) -> None:
    w = viewer(db_engine)
    binding = w.binding_with_key()
    with db_engine.begin() as conn:  # the issue needs a reviewer and an assignee
        conn.execute(
            text("UPDATE project_memberships SET roles = ARRAY['REVIEWER'] WHERE user_id = :u"),
            {"u": w.uid},
        )
    assignee, _ = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.pid, assignee, "ENGINEER")
    rs = ruleset(client, w)["id"]

    # 1. S1 with E1 failing -> R1 -> F1 (FAIL)
    s1 = snapshot(client, w, binding, pages(BAD))
    assert seal(client, w, s1).json()["state"] == "COMPLETE"
    r1 = check(client, db_engine, settings, w, s1, rs)
    f1 = e1_row(client, w, r1)
    assert f1["issueId"] is None and f1["issueStatus"] is None

    # 2. createIssue from F1
    payload = {
        "title": "Mark invalid",
        "description": "E1 mark is invalid",
        "severity": "HIGH",
        "assigneeId": str(assignee),
        "source": {"kind": "MODEL", "bindingId": str(binding), "snapshotId": s1},
        "findingId": f1["id"],
    }
    created = post_issue(client, w.pid, w.sub, payload)
    assert created.status_code == 201, created.text
    conforms(client, "createIssue", created)
    issue = created.json()
    assert issue["findingId"] == f1["id"]
    baseline = issue_state(db_engine, issue["id"])
    assert baseline[0] == "OPEN"

    # 3. a second issue for F1 is refused
    dup = post_issue(client, w.pid, w.sub, payload)
    assert dup.status_code == 409, dup.text
    conforms(client, "createIssue", dup)
    assert dup.json()["code"] == "FINDING_ALREADY_LINKED"
    assert dup.json()["details"] == {"issueId": issue["id"]}

    # 4. S2: partial scope without E1 -> NOT_EVALUATED, issue untouched
    s2 = snapshot(client, w, binding, pages(BAD, skip_e1=True), refs=["ref-c"], state="PARTIAL")
    assert seal(client, w, s2).json()["state"] == "PARTIAL"
    r2 = check(client, db_engine, settings, w, s2, rs)
    status2 = finding_status(client, w, issue["id"])
    assert status2["findingId"] == f1["id"] and status2["originRunId"] == r1
    assert status2["latest"]["runId"] == r2
    assert status2["latest"]["result"] == "NOT_EVALUATED"
    assert issue_state(db_engine, issue["id"]) == baseline

    # 5. S3: full, same scope, E1 still failing -> STILL_FAILING with R3's finding
    s3 = snapshot(client, w, binding, pages(BAD))
    assert seal(client, w, s3).json()["state"] == "COMPLETE"
    r3 = check(client, db_engine, settings, w, s3, rs)
    f3 = e1_row(client, w, r3)
    assert f3["id"] != f1["id"]
    assert (f3["issueId"], f3["issueStatus"]) == (issue["id"], "OPEN")
    status3 = finding_status(client, w, issue["id"])
    assert status3["latest"]["runId"] == r3
    assert status3["latest"]["result"] == "STILL_FAILING"
    assert status3["latest"]["findingId"] == f3["id"]

    # 6. S4: full, E1 fixed -> NOT_FOUND, issue still OPEN and unchanged
    s4 = snapshot(client, w, binding, pages("OK-7"))
    assert seal(client, w, s4).json()["state"] == "COMPLETE"
    r4 = check(client, db_engine, settings, w, s4, rs)
    status4 = finding_status(client, w, issue["id"])
    assert status4["latest"]["runId"] == r4
    assert status4["latest"]["result"] == "NOT_FOUND"
    assert issue_state(db_engine, issue["id"]) == baseline
    assert baseline[0] == "OPEN"

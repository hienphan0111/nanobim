"""listIssueActivity and the append-only ``issue_events`` rows written by every mutation."""

from __future__ import annotations

import re
import uuid
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.api.main import create_app
from nanobim_backend.infra import issue_events_repo
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token, user
from tests.test_issues_comment import comment
from tests.test_issues_create import body as create_body
from tests.test_issues_create import post as create_post
from tests.test_issues_transition import World


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def activity(w: World, sub: str, query: str = "", issue: str | None = None) -> httpx.Response:
    resp: httpx.Response = w.client.get(
        f"/v2/projects/{w.project}/issues/{issue or w.issue}/activity{query}",
        headers=token(sub),
    )
    return resp


def edit(w: World, body: dict[str, Any], key: str | None = None) -> httpx.Response:
    resp: httpx.Response = w.client.patch(
        f"/v2/projects/{w.project}/issues/{w.issue}",
        json=body,
        headers={
            **token(w.reviewer_sub),
            "Idempotency-Key": key or str(uuid.uuid4()),
            "If-Match": w.etag,
        },
    )
    if resp.status_code == 200:
        w.etag = resp.headers["ETag"]
    return resp


def journey(w: World) -> uuid.UUID:
    """create → triage → start → comment → submit → reopen → reassign → edit; returns evidence."""
    evidence = uuid.UUID(w.revision())
    assert w.act(w.reviewer_sub, "TRIAGE", "triaged").status_code == 200
    assert w.act(w.assignee_sub, "START", "").status_code == 200
    assert (
        comment(w, w.assignee_sub, body={"text": "hello", "attachmentRevisionIds": []}).status_code
        == 201
    )
    submit = w.act(w.assignee_sub, "SUBMIT", "done", evidenceRevisionIds=[str(evidence)])
    assert submit.status_code == 200, submit.text
    assert w.act(w.reviewer_sub, "REOPEN", "not good").status_code == 200
    reassign = w.act(w.reviewer_sub, "REASSIGN", "busy", newAssigneeId=str(w.spare))
    assert reassign.status_code == 200, reassign.text
    assert edit(w, {"title": "New title", "severity": "LOW"}).status_code == 200
    return evidence


def test_journey_lists_eight_rows_in_order(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    evidence = journey(w)
    resp = activity(w, w.reviewer_sub)
    assert resp.status_code == 200, resp.text
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "listIssueActivity", resp)
    items = resp.json()["items"]
    assert resp.json()["nextCursor"] is None
    assert [i["kind"] for i in items] == [
        "CREATED",
        "TRIAGED",
        "STARTED",
        "COMMENTED",
        "SUBMITTED",
        "REOPENED",
        "REASSIGNED",
        "EDITED",
    ]
    assert [(i["fromStatus"], i["toStatus"]) for i in items] == [
        (None, "OPEN"),
        ("OPEN", "TRIAGED"),
        ("TRIAGED", "IN_PROGRESS"),
        (None, None),
        ("IN_PROGRESS", "RESOLVED_PENDING_CHECK"),
        ("RESOLVED_PENDING_CHECK", "REOPENED"),
        ("REOPENED", "TRIAGED"),
        (None, None),
    ]
    assert items[0]["actorId"] == str(w.reviewer)
    assert items[0]["newAssigneeId"] == str(w.assignee)
    assert items[3]["note"] == "hello" and items[3]["actorId"] == str(w.assignee)
    assert items[4]["evidenceRevisionIds"] == [str(evidence)]
    assert items[6]["previousAssigneeId"] == str(w.assignee)
    assert items[6]["newAssigneeId"] == str(w.spare)
    assert items[7]["changedFields"] == ["title", "severity"]
    assert all(i["changedFields"] == [] for i in items[:7])


def test_long_note_is_returned_whole_audit_stays_cut(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    note = "n" * 10000
    assert w.act(w.reviewer_sub, "TRIAGE", note).status_code == 200
    items = activity(w, w.reviewer_sub).json()["items"]
    assert items[1]["note"] == note
    audit = w.rows(
        "SELECT length(reason) AS n FROM audit_records WHERE action = 'transitionIssue:TRIAGE'"
    )
    assert audit[0].n == 2000


def test_failure_after_append_rolls_back_status_and_event(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    failing = TestClient(client.app, raise_server_exceptions=False)
    with patch("nanobim_backend.app.issues.record_audit", side_effect=RuntimeError("boom")):
        resp = failing.post(
            f"/v2/projects/{w.project}/issues/{w.issue}/transitions",
            json={"action": "TRIAGE", "note": "x", "evidenceRevisionIds": []},
            headers={
                **token(w.reviewer_sub),
                "Idempotency-Key": str(uuid.uuid4()),
                "If-Match": w.etag,
            },
        )
    assert resp.status_code == 500
    assert w.rows("SELECT status FROM issues WHERE id = :i")[0].status == "OPEN"
    assert len(w.rows("SELECT 1 FROM issue_events WHERE issue_id = :i")) == 1


def test_replay_with_same_key_adds_no_row(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    key = str(uuid.uuid4())
    etag = w.etag
    first = w.act(w.reviewer_sub, "TRIAGE", "once", key=key, etag=etag)
    again = w.act(w.reviewer_sub, "TRIAGE", "once", key=key, etag=etag)
    assert first.status_code == again.status_code == 200
    assert len(w.rows("SELECT 1 FROM issue_events WHERE issue_id = :i")) == 2


def test_noop_edit_appends_nothing(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    assert edit(w, {"title": "Crack"}).status_code == 200
    assert len(w.rows("SELECT 1 FROM issue_events WHERE issue_id = :i")) == 1


def test_paging_three_three_two_and_limit_bounds(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    journey(w)
    seen: list[str] = []
    sizes: list[int] = []
    query = "?limit=3"
    while True:
        page = activity(w, w.reviewer_sub, query).json()
        sizes.append(len(page["items"]))
        seen += [i["id"] for i in page["items"]]
        if page["nextCursor"] is None:
            break
        query = f"?limit=3&cursor={page['nextCursor']}"
    assert sizes == [3, 3, 2] and len(set(seen)) == 8
    full = [i["id"] for i in activity(w, w.reviewer_sub).json()["items"]]
    assert seen == full
    for bad in ("0", "101", "abc"):
        assert activity(w, w.reviewer_sub, f"?limit={bad}").status_code == 422


def test_cursor_from_other_issue_or_tampered_is_422(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    journey(w)
    cursor = activity(w, w.reviewer_sub, "?limit=2").json()["nextCursor"]
    created = create_post(client, w.project, w.reviewer_sub, create_body(w.assignee))
    assert created.status_code == 201, created.text
    second = created.json()["id"]
    assert activity(w, w.reviewer_sub, f"?cursor={cursor}", issue=second).status_code == 422
    assert activity(w, w.reviewer_sub, f"?cursor={cursor}x").status_code == 422


def test_authorization_matches_get_issue(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    _, stranger_sub = user(db_engine, w.tenant)
    elsewhere, elsewhere_sub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, project(db_engine, w.tenant), elsewhere, "PROJECT_MANAGER")
    viewer, viewer_sub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.project, viewer, "VIEWER")
    assert activity(w, viewer_sub).status_code == 200
    for sub in (stranger_sub, elsewhere_sub):
        got = client.get(f"/v2/projects/{w.project}/issues/{w.issue}", headers=token(sub))
        act = activity(w, sub)
        assert act.status_code == got.status_code and act.json()["code"] == got.json()["code"]
    missing = str(uuid.uuid4())
    assert activity(w, w.reviewer_sub, issue=missing).status_code == 404
    second = project(db_engine, w.tenant)
    member(db_engine, w.tenant, second, w.reviewer, "REVIEWER")
    member(db_engine, w.tenant, second, w.assignee, "ENGINEER")
    foreign = create_post(client, second, w.reviewer_sub, create_body(w.assignee))
    assert foreign.status_code == 201, foreign.text
    assert activity(w, w.reviewer_sub, issue=foreign.json()["id"]).status_code == 404


def test_repo_module_has_no_update_or_delete_path() -> None:
    source = Path(issue_events_repo.__file__).read_text().lower()
    assert not re.search(r"\b(update|delete)\b", source)

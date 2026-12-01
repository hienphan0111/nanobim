"""The two-user issue acceptance journey (08_Issues_va_vi_tri.md), end to end through the API."""

from __future__ import annotations

import csv
import hashlib
import io
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import (
    ISSUER,
    NOW,
    Keys,
    member,
    project,
    tenant,
    token,
    user,
)
from tests.test_source_scan import PNG, SpyStore
from tests.test_uploads_create import body as intent_body
from tests.test_uploads_finalize import BoundedUnitOfWork, finalize


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(
        settings,
        signing_keys=Keys(),
        uow_factory=lambda: BoundedUnitOfWork(db_engine),
        object_store=SpyStore(),
    )
    app.state.clock = lambda: NOW
    return TestClient(app)


class Person:
    def __init__(self, engine: Engine, tid: uuid.UUID, pid: uuid.UUID, role: str) -> None:
        self.id, self.sub = user(engine, tid)
        member(engine, tid, pid, self.id, role)


class Journey:
    """Reviewer A, engineers B and C, viewer V in one project, driven only through HTTP."""

    def __init__(self, client: TestClient, engine: Engine, role: str = "REVIEWER") -> None:
        self.client = client
        tid = tenant(engine)
        self.pid = project(engine, tid)
        self.a = Person(engine, tid, self.pid, role)
        self.b = Person(engine, tid, self.pid, "ENGINEER")
        self.c = Person(engine, tid, self.pid, "ENGINEER")
        self.v = Person(engine, tid, self.pid, "VIEWER")
        self.issue = ""
        self.etag = ""
        self.uploads = 0

    def conforms(self, op: str, resp: httpx.Response) -> None:
        assert isinstance(self.client.app, FastAPI)
        assert_route_matches_contract(self.client.app, op, resp)

    def url(self, tail: str = "") -> str:
        return f"/v2/projects/{self.pid}/issues{tail}"

    def evidence(self, who: Person) -> str:
        """createUploadIntent, PUT, finalizeUpload of a distinct ISSUE_EVIDENCE image."""
        self.uploads += 1
        data = PNG + b"\x00" * self.uploads
        digest = hashlib.sha256(data).hexdigest()
        payload = intent_body(
            fileName=f"evidence-{self.uploads}.png",
            mimeType="image/png",
            sizeBytes=len(data),
            sha256=digest,
            purpose="ISSUE_EVIDENCE",
        )
        resp: httpx.Response = self.client.post(
            f"/v2/projects/{self.pid}/uploads",
            json=payload,
            headers={**token(who.sub), "Idempotency-Key": str(uuid.uuid4())},
        )
        assert resp.status_code == 201, resp.text
        self.conforms("createUploadIntent", resp)
        grant = resp.json()
        assert isinstance(self.client.app, FastAPI)
        self.client.app.state.object_store.simulate_presigned_put(
            grant["uploadUrl"], data, grant["requiredHeaders"]
        )
        done = finalize(
            self.client,
            self.pid,
            who.sub,
            uuid.UUID(grant["uploadId"]),
            {"sha256": digest, "sizeBytes": len(data)},
        )
        assert done.status_code == 202, done.text
        self.conforms("finalizeUpload", done)
        return str(done.json()["sourceRevisionId"])

    def get(self, who: Person) -> httpx.Response:
        resp: httpx.Response = self.client.get(self.url(f"/{self.issue}"), headers=token(who.sub))
        assert resp.status_code == 200, resp.text
        self.conforms("getIssue", resp)
        self.etag = resp.headers["ETag"]
        return resp

    def allowed(self, who: Person) -> list[str]:
        actions: list[str] = self.get(who).json()["allowedActions"]
        return actions

    def create(self, assignee: Person, evidence: list[str]) -> httpx.Response:
        payload = {
            "title": "Crack at C3",
            "description": "Near column C3",
            "severity": "HIGH",
            "assigneeId": str(assignee.id),
            "source": {"kind": "GENERAL"},
            "attachmentRevisionIds": evidence,
        }
        resp: httpx.Response = self.client.post(
            self.url(),
            json=payload,
            headers={**token(self.a.sub), "Idempotency-Key": str(uuid.uuid4())},
        )
        assert resp.status_code == 201, resp.text
        self.conforms("createIssue", resp)
        self.issue = resp.json()["id"]
        self.get(self.a)
        return resp

    def act(self, who: Person, action: str, note: str = "ok", **extra: Any) -> httpx.Response:
        payload = {"action": action, "note": note, "evidenceRevisionIds": [], **extra}
        resp: httpx.Response = self.client.post(
            self.url(f"/{self.issue}/transitions"),
            json=payload,
            headers={
                **token(who.sub),
                "Idempotency-Key": str(uuid.uuid4()),
                "If-Match": self.etag,
            },
        )
        self.conforms("transitionIssue", resp)
        if resp.status_code == 200:
            self.etag = resp.headers["ETag"]
        return resp

    def ok(self, who: Person, action: str, note: str = "ok", **extra: Any) -> dict[str, Any]:
        resp = self.act(who, action, note, **extra)
        assert resp.status_code == 200, resp.text
        body: dict[str, Any] = resp.json()
        return body

    def comment(self, who: Person, text: str) -> httpx.Response:
        resp: httpx.Response = self.client.post(
            self.url(f"/{self.issue}/comments"),
            json={"text": text, "attachmentRevisionIds": []},
            headers={
                **token(who.sub),
                "Idempotency-Key": str(uuid.uuid4()),
                "If-Match": self.etag,
            },
        )
        self.conforms("addIssueComment", resp)
        return resp

    def inbox(self, who: Person) -> list[dict[str, Any]]:
        resp: httpx.Response = self.client.get(
            "/v2/me/notifications?limit=100", headers=token(who.sub)
        )
        assert resp.status_code == 200, resp.text
        self.conforms("getNotifications", resp)
        items: list[dict[str, Any]] = resp.json()["items"]
        return [i for i in items if i.get("issueCode") is not None]

    def types(self, who: Person) -> list[str]:
        return sorted(i["type"] for i in self.inbox(who))

    def activity(self, who: Person) -> list[dict[str, Any]]:
        resp: httpx.Response = self.client.get(
            self.url(f"/{self.issue}/activity"), headers=token(who.sub)
        )
        assert resp.status_code == 200, resp.text
        self.conforms("listIssueActivity", resp)
        items: list[dict[str, Any]] = resp.json()["items"]
        return items

    def assert_inboxes(self, **expected: list[str]) -> None:
        """Exact per-person notification types so far; unnamed people must have none."""
        people = {"a": self.a, "b": self.b, "c": self.c, "v": self.v}
        for name, who in people.items():
            assert self.types(who) == sorted(expected.get(name, [])), name


@pytest.mark.parametrize("role", ["REVIEWER", "PROJECT_MANAGER"])
def test_full_journey(client: TestClient, db_engine: Engine, role: str) -> None:
    j = Journey(client, db_engine, role)
    first_created = j.evidence(j.a)
    created = j.create(j.b, [first_created]).json()
    assert created["code"] == "ISS-1" and created["status"] == "OPEN"
    assert created["attachmentRevisionIds"] == [first_created]
    (assigned,) = j.inbox(j.b)
    assert assigned["type"] == "issue.assigned"
    assert assigned["issueCode"] == "ISS-1" and assigned["issueTitle"] == "Crack at C3"
    j.assert_inboxes(b=["issue.assigned"])

    assert j.allowed(j.a) == ["TRIAGE", "REASSIGN"]
    assert j.ok(j.a, "TRIAGE", "triage note")["status"] == "TRIAGED"
    assert j.allowed(j.a) == ["REASSIGN"]
    assert j.allowed(j.b) == ["START"]
    j.assert_inboxes(b=["issue.assigned"])

    assert j.ok(j.b, "START", "starting")["status"] == "IN_PROGRESS"
    j.assert_inboxes(b=["issue.assigned"])
    assert j.comment(j.b, "working on it").status_code == 201
    j.get(j.b)
    j.assert_inboxes(b=["issue.assigned"], a=["issue.commented"])

    refused = j.act(j.b, "SUBMIT", "no proof")
    assert refused.status_code == 422, refused.text
    assert refused.json()["code"] == "VALIDATION_FAILED"
    j.assert_inboxes(b=["issue.assigned"], a=["issue.commented"])

    first_fix = j.evidence(j.b)
    assert j.ok(j.b, "SUBMIT", "fixed " + "x" * 3000, evidenceRevisionIds=[first_fix])[
        "status"
    ] == ("RESOLVED_PENDING_CHECK")
    j.assert_inboxes(b=["issue.assigned"], a=["issue.commented", "issue.submitted"])

    reopen_note = "not good enough " + "y" * 3000
    assert j.ok(j.a, "REOPEN", reopen_note)["status"] == "REOPENED"
    j.assert_inboxes(
        b=["issue.assigned", "issue.reopened"], a=["issue.commented", "issue.submitted"]
    )

    assert j.ok(j.b, "START", "again")["status"] == "IN_PROGRESS"
    second_fix = j.evidence(j.b)
    assert j.ok(j.b, "SUBMIT", "fixed again", evidenceRevisionIds=[second_fix])["status"] == (
        "RESOLVED_PENDING_CHECK"
    )
    after_resubmit = {
        "b": ["issue.assigned", "issue.reopened"],
        "a": ["issue.commented", "issue.submitted", "issue.submitted"],
    }
    j.assert_inboxes(**after_resubmit)
    assert "VERIFY_CLOSE" not in j.allowed(j.b)
    forbidden = j.act(j.b, "VERIFY_CLOSE", "self close", evidenceRevisionIds=[second_fix])
    assert forbidden.status_code == 403, forbidden.text
    assert forbidden.json()["code"] == "FORBIDDEN"
    j.assert_inboxes(**after_resubmit)
    assert "VERIFY_CLOSE" in j.allowed(j.a)

    close_evidence = j.evidence(j.a)
    close_note = "verified on site " + "z" * 3000
    assert j.ok(j.a, "VERIFY_CLOSE", close_note, evidenceRevisionIds=[close_evidence])[
        "status"
    ] == ("CLOSED")
    j.assert_inboxes(
        b=["issue.assigned", "issue.reopened", "issue.closed"],
        a=["issue.commented", "issue.submitted", "issue.submitted"],
    )
    assert j.allowed(j.a) == ["REOPEN"] and j.allowed(j.b) == []

    items = j.activity(j.a)
    assert [i["kind"] for i in items] == [
        "CREATED",
        "TRIAGED",
        "STARTED",
        "COMMENTED",
        "SUBMITTED",
        "REOPENED",
        "STARTED",
        "SUBMITTED",
        "CLOSED",
    ]
    actors = [j.a, j.a, j.b, j.b, j.b, j.a, j.b, j.b, j.a]
    assert [i["actorId"] for i in items] == [str(p.id) for p in actors]
    assert items[4]["note"].startswith("fixed ") and len(items[4]["note"]) == 3006
    assert items[5]["note"] == reopen_note
    assert items[8]["note"] == close_note
    assert items[4]["evidenceRevisionIds"] == [first_fix]
    assert items[7]["evidenceRevisionIds"] == [second_fix]
    assert items[8]["evidenceRevisionIds"] == [close_evidence]


def test_reassign_in_progress_and_refused_when_closed(
    client: TestClient, db_engine: Engine
) -> None:
    j = Journey(client, db_engine)
    j.create(j.b, [])
    j.ok(j.a, "TRIAGE")
    j.ok(j.b, "START")
    j.assert_inboxes(b=["issue.assigned"])
    reassigned = j.ok(j.a, "REASSIGN", "b is busy", newAssigneeId=str(j.c.id))
    assert reassigned["status"] == "TRIAGED" and reassigned["assigneeId"] == str(j.c.id)
    j.assert_inboxes(b=["issue.assigned", "issue.unassigned"], c=["issue.assigned"])
    last = j.activity(j.a)[-1]
    assert last["kind"] == "REASSIGNED" and last["note"] == "b is busy"
    assert last["previousAssigneeId"] == str(j.b.id) and last["newAssigneeId"] == str(j.c.id)

    j.ok(j.c, "START")
    j.ok(j.c, "SUBMIT", "done", evidenceRevisionIds=[j.evidence(j.c)])
    j.ok(j.a, "VERIFY_CLOSE", "ok", evidenceRevisionIds=[j.evidence(j.a)])
    refused = j.act(j.a, "REASSIGN", "late", newAssigneeId=str(j.b.id))
    assert refused.status_code == 409, refused.text
    assert refused.json()["code"] == "ISSUE_TRANSITION_INVALID"


def test_two_updates_with_one_etag_race(client: TestClient, db_engine: Engine) -> None:
    j = Journey(client, db_engine)
    j.create(j.b, [])
    etag = j.etag

    def update(severity: str) -> httpx.Response:
        resp: httpx.Response = client.patch(
            j.url(f"/{j.issue}"),
            json={"severity": severity},
            headers={
                **token(j.a.sub),
                "Idempotency-Key": str(uuid.uuid4()),
                "If-Match": etag,
            },
        )
        j.conforms("updateIssue", resp)
        return resp

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(update, ["LOW", "CRITICAL"]))
    assert sorted(r.status_code for r in results) == [200, 409]
    lost = next(r for r in results if r.status_code == 409)
    assert lost.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert lost.json()["details"] == {"currentRevision": 2}


def test_viewer_reads_but_cannot_act(client: TestClient, db_engine: Engine) -> None:
    j = Journey(client, db_engine)
    j.create(j.b, [])
    assert j.get(j.v).json()["allowedActions"] == []
    assert [i["kind"] for i in j.activity(j.v)] == ["CREATED"]
    denied = j.comment(j.v, "hello")
    assert denied.status_code == 403, denied.text
    assert denied.json()["code"] == "FORBIDDEN"
    j.assert_inboxes(b=["issue.assigned"])


def test_export_has_code_column_and_names(client: TestClient, db_engine: Engine) -> None:
    j = Journey(client, db_engine)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE users SET display_name = 'Bao Nguyen' WHERE id = :u"), {"u": j.b.id}
        )
    j.create(j.b, [])
    resp = client.get(j.url("/export"), headers=token(j.a.sub))
    assert resp.status_code == 200, resp.text
    j.conforms("exportIssues", resp)
    rows = list(csv.reader(io.StringIO(resp.content.decode("utf-8-sig"), newline="")))
    assert len(rows) == 2
    header, row = rows
    exported = dict(zip(header, row, strict=True))
    assert header[0] == "code" and exported["code"] == "ISS-1"
    assert exported["title"] == "Crack at C3"
    assert exported["assigneeId"] == str(j.b.id) and exported["assigneeName"] == "Bao Nguyen"

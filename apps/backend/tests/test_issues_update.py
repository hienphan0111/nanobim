"""updateIssue on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_issues_create import body as create_body
from tests.test_issues_create import post as create_post
from tests.test_issues_create import totals


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


class World:
    """A project with a REVIEWER, an ENGINEER assignee and one OPEN issue."""

    def __init__(self, client: TestClient, engine: Engine) -> None:
        self.client, self.engine = client, engine
        self.tenant = tenant(engine)
        self.project = project(engine, self.tenant)
        self.reviewer, self.reviewer_sub = self.member("REVIEWER")
        self.assignee, self.assignee_sub = self.member("ENGINEER")
        created = create_post(
            client, self.project, self.reviewer_sub, create_body(self.assignee)
        ).json()
        self.issue: str = created["id"]
        self.etag = self.get_etag()

    def member(self, role: str) -> tuple[uuid.UUID, str]:
        uid, sub = user(self.engine, self.tenant)
        member(self.engine, self.tenant, self.project, uid, role)
        return uid, sub

    def get_etag(self) -> str:
        resp = self.client.get(
            f"/v2/projects/{self.project}/issues/{self.issue}", headers=token(self.reviewer_sub)
        )
        return str(resp.headers["ETag"])

    def patch(
        self,
        payload: Any,
        sub: str | None = None,
        *,
        etag: str | None = None,
        send_etag: bool = True,
        key: str | None = None,
        project_id: uuid.UUID | None = None,
        issue: str | None = None,
    ) -> httpx.Response:
        headers = {**token(sub or self.reviewer_sub), "Idempotency-Key": key or str(uuid.uuid4())}
        if send_etag:
            headers["If-Match"] = etag or self.etag
        resp: httpx.Response = self.client.patch(
            f"/v2/projects/{project_id or self.project}/issues/{issue or self.issue}",
            json=payload,
            headers=headers,
        )
        if resp.status_code == 200:
            self.etag = resp.headers["ETag"]
        return resp

    def row(self) -> Any:
        with self.engine.begin() as conn:
            return conn.execute(text("SELECT * FROM issues WHERE id = :i"), {"i": self.issue}).one()

    def audits(self) -> list[Any]:
        with self.engine.begin() as conn:
            return list(
                conn.execute(
                    text(
                        "SELECT * FROM audit_records WHERE entity_id = :i "
                        "AND action = 'updateIssue' ORDER BY entity_revision"
                    ),
                    {"i": self.issue},
                )
            )

    def totals(self) -> tuple[int, int, int, int]:
        return totals(self.engine, self.project)

    def close(self) -> None:
        with self.engine.begin() as conn:
            conn.execute(
                text("UPDATE issues SET status = 'CLOSED', revision = revision + 1 WHERE id = :i"),
                {"i": self.issue},
            )
        self.etag = self.get_etag()


def outbox_rows(engine: Engine, project_id: uuid.UUID) -> int:
    with engine.begin() as conn:
        n: int = conn.execute(
            text("SELECT count(*) FROM outbox WHERE project_id = :p"), {"p": project_id}
        ).scalar_one()
    return n


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "updateIssue", resp)


def test_reviewer_updates_fields_and_audits_names_only(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    etag_before = w.etag
    outbox_before = outbox_rows(db_engine, w.project)
    resp = w.patch({"severity": "CRITICAL", "dueDate": "2026-12-31"})
    assert resp.status_code == 200, resp.text
    conforms(client, resp)
    assert resp.json()["revision"] == 2 and resp.json()["status"] == "OPEN"
    assert resp.headers["ETag"] == w.get_etag() != etag_before
    row = w.row()
    assert row.severity == "CRITICAL" and row.due_date == date(2026, 12, 31) and row.revision == 2
    assert row.updated_at == NOW and row.status == "OPEN"
    (audit,) = w.audits()
    assert audit.reason == "fields: dueDate, severity" and audit.entity_revision == 2
    assert "2026-12-31" not in repr(tuple(audit)) and "CRITICAL" not in repr(tuple(audit))
    with db_engine.begin() as conn:
        events: Any = conn.execute(
            text("SELECT count(*) FROM events WHERE aggregate_id = :i"), {"i": w.issue}
        ).scalar_one()
        new_revision_events: Any = conn.execute(
            text("SELECT count(*) FROM events WHERE aggregate_id = :i AND aggregate_revision = 2"),
            {"i": w.issue},
        ).scalar_one()
    assert events == 2 and new_revision_events == 0
    assert outbox_rows(db_engine, w.project) == outbox_before


def test_title_trimmed_description_cleared_and_due_date_cleared(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    assert w.patch({"dueDate": "2026-01-01"}).status_code == 200
    resp = w.patch({"title": "  New title  ", "description": "", "dueDate": None})
    assert resp.status_code == 200, resp.text
    assert resp.json()["title"] == "New title"
    row = w.row()
    assert row.title == "New title" and row.description == "" and row.due_date is None
    assert w.audits()[-1].reason == "fields: description, dueDate, title"


def test_no_change_is_200_without_revision_or_audit(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    before = w.totals()
    resp = w.patch({"title": " Crack ", "severity": "HIGH", "dueDate": None})
    assert resp.status_code == 200 and resp.json()["revision"] == 1
    assert resp.headers["ETag"] == w.get_etag()
    conforms(client, resp)
    assert w.totals() == before and w.audits() == []


def test_if_match_required_and_stale(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    assert w.patch({"severity": "LOW"}, send_etag=False).status_code == 428
    stale = w.etag
    assert w.patch({"severity": "LOW"}).status_code == 200
    before = w.totals()
    resp = w.patch({"severity": "CRITICAL"}, etag=stale)
    assert resp.status_code == 409 and resp.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert resp.json()["details"] == {"currentRevision": 2}
    conforms(client, resp)
    _, viewer = w.member("VIEWER")
    assert w.patch({"severity": "LOW"}, viewer, etag=stale).status_code == 409
    assert w.totals() == before


def test_concurrent_updates_with_same_etag(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    etag = w.etag
    with ThreadPoolExecutor(2) as pool:
        results = list(
            pool.map(
                lambda sev: w.patch({"severity": sev}, etag=etag).status_code, ["LOW", "CRITICAL"]
            )
        )
    assert sorted(results) == [200, 409]
    assert w.row().revision == 2 and len(w.audits()) == 1


def test_authority_and_scope_errors_change_nothing(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    _, viewer = w.member("VIEWER")
    _, stranger = user(db_engine, w.tenant)
    before, row = w.totals(), w.row()
    assert w.patch({"severity": "LOW"}, viewer).status_code == 403
    assert w.patch({"severity": "LOW"}, w.assignee_sub).status_code == 403
    assert w.patch({"severity": "LOW"}, stranger).status_code == 404
    assert w.patch({"severity": "LOW"}, issue=str(uuid.uuid4())).status_code == 404
    other = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other, w.reviewer, "REVIEWER")
    resp = w.patch({"severity": "LOW"}, project_id=other)
    assert resp.status_code == 404
    conforms(client, resp)
    archived = project(db_engine, w.tenant, archived=True)
    member(db_engine, w.tenant, archived, w.reviewer, "REVIEWER")
    resp = w.patch({"severity": "LOW"}, project_id=archived)
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"
    assert w.totals() == before and w.row() == row


def test_closed_issue_is_409(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    w.close()
    before, row = w.totals(), w.row()
    resp = w.patch({"severity": "LOW"})
    assert resp.status_code == 409 and resp.json()["code"] == "ISSUE_CLOSED"
    assert resp.json()["message"] == "Issue đã đóng; mở lại trước khi sửa."
    conforms(client, resp)
    assert w.totals() == before and w.row() == row


@pytest.mark.parametrize(
    ("payload", "pointer"),
    [
        ({}, ""),
        ({"assigneeId": str(uuid.uuid4())}, "/body"),
        ({"status": "CLOSED"}, "/body"),
        ({"title": "   "}, "/body/title"),
        ({"title": "x" * 201}, "/body/title"),
        ({"description": None}, "/body/description"),
        ({"severity": "URGENT"}, "/body/severity"),
        ({"dueDate": "2026-02-30"}, "/body/dueDate"),
        ([], ""),
    ],
)
def test_invalid_bodies_are_422(
    client: TestClient, db_engine: Engine, payload: Any, pointer: str
) -> None:
    w = World(client, db_engine)
    before, row = w.totals(), w.row()
    resp = w.patch(payload)
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert resp.json()["fieldErrors"][0]["path"].startswith("/body" if pointer else "")
    if pointer:
        assert any(e["path"] == pointer for e in resp.json()["fieldErrors"])
    conforms(client, resp)
    assert w.totals() == before and w.row() == row


def test_idempotent_replay(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    key, stale = str(uuid.uuid4()), w.etag
    first = w.patch({"severity": "LOW"}, key=key)
    snapshot = w.totals()
    again = w.patch({"severity": "LOW"}, key=key, etag=stale)
    assert first.status_code == again.status_code == 200
    assert again.json() == first.json() and again.headers["ETag"] == first.headers["ETag"]
    conflict = w.patch({"severity": "HIGH"}, key=key)
    assert conflict.status_code == 409 and conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert w.totals() == snapshot and w.row().revision == 2 and len(w.audits()) == 1

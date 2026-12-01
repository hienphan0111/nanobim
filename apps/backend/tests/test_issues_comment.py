"""addIssueComment on real PostgreSQL."""

from __future__ import annotations

import uuid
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
from tests.test_issues_transition import World


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def comment(
    w: World,
    sub: str,
    *,
    etag: str | None = None,
    send_etag: bool = True,
    key: str | None = None,
    body: dict[str, Any] | None = None,
    project_id: uuid.UUID | None = None,
) -> httpx.Response:
    headers = {**token(sub), "Idempotency-Key": key or str(uuid.uuid4())}
    if send_etag:
        headers["If-Match"] = etag or w.etag
    payload = {"text": "secret words", "attachmentRevisionIds": []} if body is None else body
    resp: httpx.Response = w.client.post(
        f"/v2/projects/{project_id or w.project}/issues/{w.issue}/comments",
        json=payload,
        headers=headers,
    )
    return resp


def conforms(w: World, resp: httpx.Response) -> None:
    assert isinstance(w.client.app, FastAPI)
    assert_route_matches_contract(w.client.app, "addIssueComment", resp)


def count(w: World, table: str) -> int:
    with w.engine.begin() as conn:
        return int(conn.execute(text(f"SELECT count(*) FROM {table}")).scalar_one())


def test_comment_keeps_revision_and_audits_without_text(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    resp = comment(w, w.assignee_sub)
    assert resp.status_code == 201, resp.text
    conforms(w, resp)
    assert resp.json()["authorId"] == str(w.assignee)
    assert resp.json()["issueId"] == w.issue
    assert resp.headers["ETag"] == w.etag and w.get_etag() == w.etag
    rows = w.rows(
        "SELECT action, entity_revision, reason, entity_id FROM audit_records "
        "WHERE action = 'addIssueComment'"
    )
    assert len(rows) == 1 and rows[0].entity_revision == 1
    assert str(rows[0].entity_id) == resp.json()["id"] and rows[0].reason is None
    dump = w.rows(
        "SELECT to_jsonb(a)::text AS t FROM audit_records a WHERE action = 'addIssueComment'"
    )
    assert "secret words" not in dump[0][0]


def test_two_comments_then_stale_and_missing_if_match(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    stale = w.etag
    assert comment(w, w.assignee_sub).status_code == 201
    assert comment(w, w.assignee_sub).status_code == 201
    assert w.act(w.reviewer_sub, "TRIAGE").status_code == 200
    resp = comment(w, w.assignee_sub, etag=stale)
    assert resp.status_code == 409 and resp.json()["code"] == "PRECONDITION_FAILED_STALE"
    conforms(w, resp)
    assert comment(w, w.assignee_sub, send_etag=False).status_code == 428


def test_authorization(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    _v, viewer = w._member("VIEWER")
    assert comment(w, viewer).status_code == 403
    _, stranger = user(db_engine, w.tenant)
    assert comment(w, stranger).status_code == 404
    other = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other, w.assignee, "ENGINEER")
    assert comment(w, w.assignee_sub, project_id=other).status_code == 404
    foreign = project(db_engine, tenant(db_engine))
    assert comment(w, w.assignee_sub, project_id=foreign).status_code == 404
    archived = project(db_engine, w.tenant, archived=True)
    member(db_engine, w.tenant, archived, w.assignee, "ENGINEER")
    resp = comment(w, w.assignee_sub, project_id=archived)
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"
    assert count(w, "issue_comments") == 0


def test_revoked_member_cannot_comment_or_replay(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    key = str(uuid.uuid4())
    assert comment(w, w.assignee_sub, key=key).status_code == 201
    before = count(w, "audit_records")
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET active = false WHERE user_id = :u"),
            {"u": w.assignee},
        )
    for request_key in (key, str(uuid.uuid4())):
        resp = comment(w, w.assignee_sub, key=request_key)
        assert resp.status_code == 404
        conforms(w, resp)
    assert count(w, "issue_comments") == 1
    assert count(w, "audit_records") == before


def test_body_validation(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    for bad in ({"text": "", "attachmentRevisionIds": []}, {"text": "x"}):
        resp = comment(w, w.assignee_sub, body=bad)
        assert resp.status_code == 400
        conforms(w, resp)
    many = [str(uuid.uuid4()) for _ in range(21)]  # too many: refused before any lookup
    resp = comment(w, w.assignee_sub, body={"text": "x", "attachmentRevisionIds": many})
    assert resp.status_code == 422
    conforms(w, resp)
    dup = w.revision()
    resp = comment(w, w.assignee_sub, body={"text": "x", "attachmentRevisionIds": [dup, dup]})
    assert resp.status_code == 201 and resp.json()["attachmentRevisionIds"] == [dup]
    assert count(w, "issue_comments") == 1


def test_idempotent_replay(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    key = str(uuid.uuid4())
    first = comment(w, w.assignee_sub, key=key)
    again = comment(w, w.assignee_sub, key=key)
    assert first.status_code == again.status_code == 201
    assert again.json() == first.json()
    assert again.headers["ETag"] == first.headers["ETag"]
    before = count(w, "audit_records")
    conflict = comment(
        w, w.assignee_sub, key=key, body={"text": "different", "attachmentRevisionIds": []}
    )
    assert conflict.status_code == 409 and conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    conforms(w, conflict)
    assert count(w, "issue_comments") == 1
    assert count(w, "audit_records") == before


def test_attachment_limit_counts_entries_before_deduplication(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    ids = [w.revision(), w.revision()]
    before = count(w, "audit_records")
    resp = comment(
        w, w.assignee_sub, body={"text": "x", "attachmentRevisionIds": ids * 10 + ids[:1]}
    )
    assert resp.status_code == 422
    conforms(w, resp)
    assert count(w, "issue_comments") == 0
    assert count(w, "audit_records") == before
    resp = comment(w, w.assignee_sub, body={"text": "x", "attachmentRevisionIds": ids * 10})
    assert resp.status_code == 201
    assert resp.json()["attachmentRevisionIds"] == ids
    conforms(w, resp)


def test_comment_on_closed_issue_preserves_text(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    assert w.act(w.reviewer_sub, "TRIAGE").status_code == 200
    assert w.act(w.assignee_sub, "START").status_code == 200
    assert w.act(w.assignee_sub, "SUBMIT", evidenceRevisionIds=[w.revision()]).status_code == 200
    assert (
        w.act(w.reviewer_sub, "VERIFY_CLOSE", evidenceRevisionIds=[w.revision()]).status_code == 200
    )
    raw = "  <b>Nội dung</b>\n "
    resp = comment(w, w.spare_sub, body={"text": raw, "attachmentRevisionIds": []})
    assert resp.status_code == 201
    conforms(w, resp)
    assert resp.json()["text"] == raw
    assert resp.headers["ETag"] == w.etag == w.get_etag()
    assert w.rows("SELECT text FROM issue_comments WHERE issue_id = :i")[0].text == raw

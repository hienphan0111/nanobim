"""Evidence and attachment ids are validated the same way on every issue write."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from dataclasses import replace
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import project, token
from tests.test_issues_comment import client as client
from tests.test_issues_comment import comment
from tests.test_issues_create import body as create_body
from tests.test_issues_create import post as create_post
from tests.test_issues_transition import World
from tests.test_sources_repo import SHA, _intent

KINDS = ("unknown", "not_finalized", "other_project", "wrong_purpose", "rejected")


def pending_upload(w: World) -> str:
    """An ISSUE_EVIDENCE upload intent that was never finalized, so it has no source revision."""
    intent = replace(
        _intent(w.tenant, w.project, w.reviewer, sha256=SHA),
        purpose="ISSUE_EVIDENCE",
        mime_type="image/png",
    )
    with SqlUnitOfWork(w.engine) as uow:
        uow.sources.insert_intent(intent)
    return str(intent.id)


def bad_id(w: World, kind: str) -> str:
    if kind == "unknown":
        return str(uuid.uuid4())
    if kind == "not_finalized":
        return pending_upload(w)
    if kind == "other_project":
        return w.revision(project=project(w.engine, w.tenant))
    if kind == "wrong_purpose":
        return w.revision(purpose="REFERENCE_DOCUMENT")
    return w.revision(state="REJECTED")


def to_in_progress(w: World) -> None:
    assert w.act(w.reviewer_sub, "TRIAGE").status_code == 200
    assert w.act(w.assignee_sub, "START").status_code == 200


def to_pending(w: World) -> None:
    to_in_progress(w)
    assert w.act(w.assignee_sub, "SUBMIT", evidenceRevisionIds=[w.revision()]).status_code == 200


def snapshot(w: World) -> tuple[Any, ...]:
    return (
        w.totals(),
        w.get_etag(),
        w.rows("SELECT count(*) AS n FROM issue_events")[0].n,
        w.rows("SELECT count(*) AS n FROM notifications")[0].n,
    )


def check(w: World, resp: httpx.Response, pointer: str, before: tuple[Any, ...]) -> None:
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["code"] == "VALIDATION_FAILED"
    assert [e["path"] for e in body["fieldErrors"]] == [pointer]
    assert snapshot(w) == before


def uniform(w: World, send: Callable[[str], httpx.Response], pointer: str) -> None:
    """Every kind answers byte-for-byte alike apart from the correlation id."""
    answers = set()
    for kind in KINDS:
        before = snapshot(w)
        resp = send(bad_id(w, kind))
        check(w, resp, pointer, before)
        body = resp.json()
        answers.add((body["code"], body["message"], str(body["fieldErrors"])))
    assert len(answers) == 1


@pytest.mark.parametrize("action", ["SUBMIT", "VERIFY_CLOSE"])
def test_transition_refuses_unusable_evidence(
    client: TestClient, db_engine: Engine, action: str
) -> None:
    w = World(client, db_engine)
    (to_in_progress if action == "SUBMIT" else to_pending)(w)
    actor = w.assignee_sub if action == "SUBMIT" else w.reviewer_sub
    good = w.revision()
    uniform(
        w,
        lambda bad: w.act(actor, action, evidenceRevisionIds=[good, bad]),
        "/body/evidenceRevisionIds/1",
    )


def test_first_failing_item_is_reported(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    to_in_progress(w)
    ids = [w.revision(), str(uuid.uuid4()), w.revision(state="REJECTED")]
    resp = w.act(w.assignee_sub, "SUBMIT", evidenceRevisionIds=ids)
    assert [e["path"] for e in resp.json()["fieldErrors"]] == ["/body/evidenceRevisionIds/1"]


def test_repair_revision_is_checked(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    to_in_progress(w)
    uniform(
        w,
        lambda bad: w.act(w.assignee_sub, "SUBMIT", repairRevisionId=bad),
        "/body/repairRevisionId",
    )
    ok = w.act(w.assignee_sub, "SUBMIT", repairRevisionId=w.revision())
    assert ok.status_code == 200, ok.text


def test_more_than_ten_or_duplicate_evidence_is_422(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    to_in_progress(w)
    before = snapshot(w)
    many = [w.revision() for _ in range(11)]
    check(
        w,
        w.act(w.assignee_sub, "SUBMIT", evidenceRevisionIds=many),
        "/body/evidenceRevisionIds/10",
        before,
    )
    one = w.revision()
    check(
        w,
        w.act(w.assignee_sub, "SUBMIT", evidenceRevisionIds=[one, one]),
        "/body/evidenceRevisionIds/1",
        before,
    )


def test_verify_close_needs_note_and_proof(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    to_pending(w)
    before = snapshot(w)
    no_proof = w.act(w.reviewer_sub, "VERIFY_CLOSE", "looks fine")
    assert no_proof.status_code == 422
    assert no_proof.json()["fieldErrors"][0]["path"] == "/body/evidenceRevisionIds"
    no_note = w.act(w.reviewer_sub, "VERIFY_CLOSE", "", evidenceRevisionIds=[w.revision()])
    assert no_note.status_code == 422
    assert no_note.json()["fieldErrors"][0]["path"] == "/body/note"
    assert snapshot(w) == before
    ok = w.act(w.reviewer_sub, "VERIFY_CLOSE", "checked", evidenceRevisionIds=[w.revision()])
    assert ok.status_code == 200 and ok.json()["status"] == "CLOSED"


def test_verify_close_accepts_a_repair_alone(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    to_pending(w)
    ok = w.act(w.reviewer_sub, "VERIFY_CLOSE", "checked", repairRevisionId=w.revision())
    assert ok.status_code == 200


def test_triage_and_start_take_an_empty_note(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    assert w.act(w.reviewer_sub, "TRIAGE", "").status_code == 200
    assert w.act(w.assignee_sub, "START", "").status_code == 200


def test_reopened_submit_keeps_the_first_submitted_evidence(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    to_in_progress(w)
    first, second = w.revision(), w.revision()
    assert w.act(w.assignee_sub, "SUBMIT", evidenceRevisionIds=[first]).status_code == 200
    assert w.act(w.reviewer_sub, "REOPEN", "no").status_code == 200
    assert w.act(w.assignee_sub, "START", "").status_code == 200
    assert w.act(w.assignee_sub, "SUBMIT", evidenceRevisionIds=[second]).status_code == 200
    page = client.get(
        f"/v2/projects/{w.project}/issues/{w.issue}/activity",
        headers=token(w.reviewer_sub),
    )
    assert page.status_code == 200, page.text
    submitted = [i for i in page.json()["items"] if i["kind"] == "SUBMITTED"]
    assert [i["evidenceRevisionIds"] for i in submitted] == [[first], [second]]


def test_create_refuses_unusable_attachments(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    good = w.revision()

    def send(bad: str) -> httpx.Response:
        return create_post(
            client,
            w.project,
            w.reviewer_sub,
            create_body(w.assignee, attachmentRevisionIds=[good, bad]),
        )

    uniform(w, send, "/body/attachmentRevisionIds/1")


def test_create_stores_and_returns_attachments(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    ids = [w.revision(), w.revision()]
    resp = create_post(
        client, w.project, w.reviewer_sub, create_body(w.assignee, attachmentRevisionIds=ids)
    )
    assert resp.status_code == 201, resp.text
    assert resp.json()["attachmentRevisionIds"] == ids
    got = client.get(
        f"/v2/projects/{w.project}/issues/{resp.json()['id']}", headers=token(w.reviewer_sub)
    )
    assert got.json()["attachmentRevisionIds"] == ids
    assert got.json()["attachmentRevisionIds"] != []
    assert (
        client.get(
            f"/v2/projects/{w.project}/issues/{w.issue}", headers=token(w.reviewer_sub)
        ).json()["attachmentRevisionIds"]
        == []
    )


def test_comment_refuses_unusable_attachments(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    good = w.revision()
    uniform(
        w,
        lambda bad: comment(
            w, w.assignee_sub, body={"text": "x", "attachmentRevisionIds": [good, bad]}
        ),
        "/body/attachmentRevisionIds/1",
    )
    with db_engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM issue_comments")).scalar_one() == 0
    ok = comment(w, w.assignee_sub, body={"text": "x", "attachmentRevisionIds": [good]})
    assert ok.status_code == 201

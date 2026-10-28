"""approveBasis through a real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_basis_create import active_source, payload
from tests.test_basis_create import post as create_post
from tests.test_references_approve import grant
from tests.test_sources_repo import World


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


@dataclass
class Setup:
    w: World
    creator_sub: str
    approver: uuid.UUID
    approver_sub: str
    src: uuid.UUID


def setup(engine: Engine, granted: bool = True) -> Setup:
    w = World(engine)
    w.tenant = tenant(engine)
    w.user, creator_sub = user(engine, w.tenant)
    w.project = project(engine, w.tenant)
    member(engine, w.tenant, w.project, w.user, "ENGINEER")
    approver, approver_sub = user(engine, w.tenant)
    member(engine, w.tenant, w.project, approver, "VIEWER")
    if granted:
        grant(engine, w.tenant, w.project, approver)
    return Setup(w, creator_sub, approver, approver_sub, active_source(w))


def propose(client: TestClient, s: Setup, *sources: uuid.UUID) -> dict[str, Any]:
    resp = create_post(client, s.w.project, s.creator_sub, payload(*(sources or (s.src,))))
    assert resp.status_code == 201, resp.text
    out: dict[str, Any] = resp.json()
    return out


def decide(
    client: TestClient,
    s: Setup,
    basis: dict[str, Any],
    sub: str | None = None,
    *,
    etag: str | bool = True,
    key: str | None = None,
    project_id: uuid.UUID | None = None,
    version_id: str | None = None,
    **fields: Any,
) -> httpx.Response:
    body = {"decision": "APPROVE", "revisionId": basis["id"], "note": "ok", **fields}
    headers = {**token(sub or s.approver_sub), "Idempotency-Key": key or str(uuid.uuid4())}
    if etag is True:
        headers["If-Match"] = basis["etag"]
    elif isinstance(etag, str):
        headers["If-Match"] = etag
    resp: httpx.Response = client.post(
        f"/v2/projects/{project_id or s.w.project}/basis-versions/{version_id or basis['id']}"
        "/approvals",
        json=body,
        headers=headers,
    )
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "approveBasis", resp)
    return resp


def row(engine: Engine, basis_id: str) -> tuple[str, int]:
    with engine.begin() as conn:
        r = conn.execute(
            text("SELECT state, revision FROM basis_versions WHERE id = :i"), {"i": basis_id}
        ).one()
    return str(r[0]), int(r[1])


def counts(engine: Engine) -> tuple[int, int]:
    with engine.begin() as conn:
        a: Any = conn.execute(text("SELECT count(*) FROM basis_approval_records")).scalar_one()
        b: Any = conn.execute(
            text("SELECT count(*) FROM audit_records WHERE action LIKE 'basis.%'")
        ).scalar_one()
    return int(a), int(b)


def actions(engine: Engine) -> list[str]:
    with engine.begin() as conn:
        found: list[Any] = list(
            conn.execute(
                text("SELECT action FROM audit_records WHERE action LIKE 'basis.%'")
            ).scalars()
        )
    return sorted(str(a) for a in found)


def test_approve_then_supersede_is_tc2_project_05_p(client: TestClient, db_engine: Engine) -> None:
    s = setup(db_engine)
    b1 = propose(client, s)
    first = decide(client, s, b1)
    assert first.status_code == 201, first.text
    assert row(db_engine, b1["id"]) == ("APPROVED_ACTIVE", 2)
    b2 = propose(client, s)
    listed = client.get(f"/v2/projects/{s.w.project}/basis-versions", headers=token(s.creator_sub))
    b2_etag = next(i["etag"] for i in listed.json()["items"] if i["id"] == b2["id"])
    resp = decide(client, s, b2, etag=b2_etag)
    assert resp.status_code == 201, resp.text
    rec = resp.json()
    assert (rec["resourceId"], rec["revisionId"], rec["actorId"], rec["decision"]) == (
        b2["id"],
        b2["id"],
        str(s.approver),
        "APPROVE",
    )
    assert row(db_engine, b1["id"]) == ("SUPERSEDED", 3)
    assert row(db_engine, b2["id"]) == ("APPROVED_ACTIVE", 2)
    after = client.get(f"/v2/projects/{s.w.project}/basis-versions", headers=token(s.creator_sub))
    assert resp.headers["ETag"] == next(
        i["etag"] for i in after.json()["items"] if i["id"] == b2["id"]
    )
    assert resp.headers["ETag"] == make_etag("basis-version", b2["id"], 2)
    assert actions(db_engine) == [
        "basis.approved",
        "basis.approved",
        "basis.created",
        "basis.created",
        "basis.superseded",
    ]
    assert counts(db_engine)[0] == 2


def test_reject_is_terminal_and_records_the_note(client: TestClient, db_engine: Engine) -> None:
    s = setup(db_engine)
    b = propose(client, s)
    resp = decide(client, s, b, decision="REJECT", note="needs work")
    assert resp.status_code == 201, resp.text
    assert resp.json()["decision"] == "REJECT"
    assert row(db_engine, b["id"]) == ("REJECTED", 2)
    with db_engine.begin() as conn:
        reason: Any = conn.execute(
            text("SELECT reason FROM audit_records WHERE action = 'basis.rejected'")
        ).scalar_one()
    assert reason == "needs work"
    again = decide(client, s, b, etag=resp.headers["ETag"])
    assert again.status_code == 409
    assert again.json()["code"] == "BASIS_STATE_INVALID"
    assert again.json()["details"] == {"state": "REJECTED"}


def test_creator_cannot_approve_even_with_grants(client: TestClient, db_engine: Engine) -> None:
    s = setup(db_engine)
    b = propose(client, s)
    grant(db_engine, s.w.tenant, s.w.project, s.w.user)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET roles = '{PROJECT_MANAGER}' WHERE user_id = :u"),
            {"u": s.w.user},
        )
    before = counts(db_engine)
    resp = decide(client, s, b, sub=s.creator_sub, etag='"stale"')
    assert resp.status_code == 403
    assert resp.json()["code"] == "FORBIDDEN"
    assert resp.json()["details"] == {"reason": "DUAL_CONTROL"}
    assert counts(db_engine) == before
    assert row(db_engine, b["id"]) == ("IN_REVIEW", 1)


def test_manager_without_grant_is_forbidden(client: TestClient, db_engine: Engine) -> None:
    s = setup(db_engine)
    b = propose(client, s)
    other, sub = user(db_engine, s.w.tenant)
    member(db_engine, s.w.tenant, s.w.project, other, "PROJECT_MANAGER")
    before = counts(db_engine)
    resp = decide(client, s, b, sub=sub)
    assert (resp.status_code, resp.json()["code"]) == (403, "FORBIDDEN")
    assert "details" not in resp.json()
    assert counts(db_engine) == before


def test_missing_if_match_is_428_and_stale_carries_current_revision(
    client: TestClient, db_engine: Engine
) -> None:
    s = setup(db_engine)
    b = propose(client, s)
    before = counts(db_engine)
    assert decide(client, s, b, etag=False).status_code == 428
    stale = decide(client, s, b, etag=make_etag("basis-version", b["id"], 9))
    assert stale.status_code == 409
    assert stale.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert stale.json()["details"] == {"currentRevision": 1}
    assert counts(db_engine) == before


def test_revision_mismatch(client: TestClient, db_engine: Engine) -> None:
    s = setup(db_engine)
    b = propose(client, s)
    before = counts(db_engine)
    resp = decide(client, s, b, revisionId=str(uuid.uuid4()))
    assert (resp.status_code, resp.json()["code"]) == (409, "BASIS_REVISION_MISMATCH")
    assert counts(db_engine) == before


def test_archived_project(client: TestClient, db_engine: Engine) -> None:
    s = setup(db_engine)
    b = propose(client, s)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now()"))
    before = counts(db_engine)
    resp = decide(client, s, b)
    assert (resp.status_code, resp.json()["code"]) == (409, "PROJECT_ARCHIVED")
    assert counts(db_engine) == before


def test_unknown_and_foreign_versions_are_404(client: TestClient, db_engine: Engine) -> None:
    s = setup(db_engine)
    b = propose(client, s)
    other = project(db_engine, s.w.tenant)
    member(db_engine, s.w.tenant, other, s.approver, "VIEWER")
    grant(db_engine, s.w.tenant, other, s.approver)
    before = counts(db_engine)
    assert decide(client, s, b, version_id=str(uuid.uuid4())).status_code == 404
    assert decide(client, s, b, project_id=other).status_code == 404
    assert decide(client, s, b, version_id="not-a-uuid").status_code == 404
    assert counts(db_engine) == before


def test_source_archived_after_create_is_409_listing_it(
    client: TestClient, db_engine: Engine
) -> None:
    s = setup(db_engine)
    gone, kept = active_source(s.w), s.src
    b = propose(client, s, gone, kept)
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_references SET state = 'ARCHIVED', archive_reason = 'x' "
                "WHERE source_revision_id = :s"
            ),
            {"s": gone},
        )
    before = counts(db_engine)
    resp = decide(client, s, b)
    assert (resp.status_code, resp.json()["code"]) == (409, "BASIS_SOURCE_NOT_ACTIVE")
    assert resp.json()["details"] == {"sourceRevisionIds": [str(gone)]}
    assert counts(db_engine) == before
    assert row(db_engine, b["id"]) == ("IN_REVIEW", 1)
    # REJECT does not need live sources.
    assert decide(client, s, b, decision="REJECT").status_code == 201


def test_replay_returns_the_stored_201_once(client: TestClient, db_engine: Engine) -> None:
    s = setup(db_engine)
    b = propose(client, s)
    key = str(uuid.uuid4())
    first = decide(client, s, b, key=key)
    again = decide(client, s, b, key=key)
    assert first.status_code == again.status_code == 201
    assert again.json() == first.json() and again.headers["ETag"] == first.headers["ETag"]
    assert counts(db_engine)[0] == 1
    assert row(db_engine, b["id"]) == ("APPROVED_ACTIVE", 2)


def test_failure_after_supersede_rolls_everything_back(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    s = setup(db_engine)
    b1, b2 = propose(client, s), propose(client, s)
    assert decide(client, s, b1).status_code == 201
    before = counts(db_engine)

    def boom(*_a: Any, **_k: Any) -> None:
        raise RuntimeError("forced")

    monkeypatch.setattr(
        "nanobim_backend.infra.basis_repo.SqlBasisRepository.insert_approval_record", boom
    )
    failing = TestClient(client.app, raise_server_exceptions=False)
    resp = failing.post(
        f"/v2/projects/{s.w.project}/basis-versions/{b2['id']}/approvals",
        json={"decision": "APPROVE", "revisionId": b2["id"], "note": "n"},
        headers={
            **token(s.approver_sub),
            "Idempotency-Key": str(uuid.uuid4()),
            "If-Match": b2["etag"],
        },
    )
    assert resp.status_code == 500
    assert row(db_engine, b1["id"]) == ("APPROVED_ACTIVE", 2)
    assert row(db_engine, b2["id"]) == ("IN_REVIEW", 1)
    assert counts(db_engine) == before

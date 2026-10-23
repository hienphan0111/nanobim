"""approveReference on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.references import approve_reference
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_references_create import body as create_body
from tests.test_references_create import post as create_post
from tests.test_references_create import source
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
    engine: Engine
    creator_sub: str
    approver: uuid.UUID
    approver_sub: str
    src: uuid.UUID
    ref: dict[str, Any]


def grant(engine: Engine, t: uuid.UUID, p: uuid.UUID, u: uuid.UUID) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO project_capability_grants (tenant_id, project_id, user_id, "
                "capability) VALUES (:t, :p, :u, 'technical.approve')"
            ),
            {"t": t, "p": p, "u": u},
        )


def setup(client: TestClient, engine: Engine, code: str = "STD-1", granted: bool = True) -> Setup:
    w = World(engine)
    w.tenant = tenant(engine)
    w.user, creator_sub = user(engine, w.tenant)
    w.project = project(engine, w.tenant)
    member(engine, w.tenant, w.project, w.user, "ENGINEER")
    approver, approver_sub = user(engine, w.tenant)
    member(engine, w.tenant, w.project, approver, "VIEWER")
    if granted:
        grant(engine, w.tenant, w.project, approver)
    s = Setup(w, engine, creator_sub, approver, approver_sub, source(w), {})
    s.ref = new_reference(client, s, code)
    return s


def new_reference(client: TestClient, s: Setup, code: str, src: uuid.UUID | None = None) -> Any:
    resp = create_post(
        client, s.w.project, s.creator_sub, create_body(s.w, src or s.src, code=code)
    )
    assert resp.status_code == 201, resp.text
    return resp.json()


def decide(
    client: TestClient,
    s: Setup,
    ref: dict[str, Any] | None = None,
    sub: str | None = None,
    *,
    etag: str | bool = True,
    key: str | None = None,
    project_id: uuid.UUID | None = None,
    **fields: Any,
) -> httpx.Response:
    ref = ref or s.ref
    payload = {
        "decision": "APPROVE",
        "revisionId": ref["sourceRevisionId"],
        "note": "ok",
        **fields,
    }
    headers = {**token(sub or s.approver_sub), "Idempotency-Key": key or str(uuid.uuid4())}
    if etag is True:
        headers["If-Match"] = ref["etag"]
    elif isinstance(etag, str):
        headers["If-Match"] = etag
    resp: httpx.Response = client.post(
        f"/v2/projects/{project_id or s.w.project}/references/{ref['id']}/approvals",
        json=payload,
        headers=headers,
    )
    return resp


def counts(engine: Engine) -> tuple[int, int]:
    with engine.begin() as conn:
        a: Any = conn.execute(text("SELECT count(*) FROM approval_records")).scalar_one()
        b: Any = conn.execute(
            text("SELECT count(*) FROM audit_records WHERE action LIKE 'reference.%'")
        ).scalar_one()
    return int(a), int(b)


def state(engine: Engine, ref_id: str) -> tuple[str, int]:
    with engine.begin() as conn:
        r = conn.execute(
            text("SELECT state, revision FROM project_references WHERE id = :i"), {"i": ref_id}
        ).one()
    return str(r[0]), int(r[1])


def test_approve_by_granted_member(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    base = counts(db_engine)
    resp = decide(client, s)
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "approveReference", resp)
    assert resp.status_code == 201, resp.text
    rec = resp.json()
    assert (rec["resourceId"], rec["actorId"], rec["decision"]) == (
        s.ref["id"],
        str(s.approver),
        "APPROVE",
    )
    assert rec["revisionId"] == s.ref["sourceRevisionId"]
    assert state(db_engine, s.ref["id"]) == ("APPROVED_ACTIVE", 2)
    listed = client.get(f"/v2/projects/{s.w.project}/references", headers=token(s.creator_sub))
    assert resp.headers["ETag"] == listed.json()["items"][0]["etag"]
    assert resp.headers["ETag"] == make_etag("reference", s.ref["id"], 2)
    assert counts(db_engine) == (base[0] + 1, base[1] + 1)


def test_approve_supersedes_the_active_reference_with_the_same_code(
    client: TestClient, db_engine: Engine
) -> None:
    s = setup(client, db_engine)
    assert decide(client, s).status_code == 201
    newer = new_reference(client, s, " std-1 ")
    assert decide(client, s, newer).status_code == 201
    assert state(db_engine, s.ref["id"]) == ("SUPERSEDED", 3)
    assert state(db_engine, newer["id"]) == ("APPROVED_ACTIVE", 2)
    with db_engine.begin() as conn:
        actions: list[str] = sorted(
            conn.execute(
                text("SELECT action FROM audit_records WHERE action LIKE 'reference.%'")
            ).scalars()
        )
    assert actions == [
        "reference.approved",
        "reference.approved",
        "reference.created",
        "reference.created",
        "reference.superseded",
    ]


def test_failure_after_supersede_rolls_both_back(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    s = setup(client, db_engine)
    assert decide(client, s).status_code == 201
    newer = new_reference(client, s, "STD-1")
    before = counts(db_engine)

    def boom(*_a: Any, **_k: Any) -> None:
        raise RuntimeError("forced")

    monkeypatch.setattr(
        "nanobim_backend.infra.references_repo.SqlReferencesRepository.append_approval", boom
    )
    scope = ProjectScope(s.w.tenant, s.w.project, s.approver, frozenset({"technical.approve"}))
    body = {"decision": "APPROVE", "revisionId": newer["sourceRevisionId"], "note": "n"}
    with pytest.raises(RuntimeError), SqlUnitOfWork(db_engine) as uow:
        approve_reference(uow, scope, uuid.UUID(newer["id"]), body, newer["etag"], uuid.uuid4())
    assert state(db_engine, s.ref["id"]) == ("APPROVED_ACTIVE", 2)
    assert state(db_engine, newer["id"]) == ("IN_REVIEW", 1)
    assert counts(db_engine) == before


def test_reject_returns_to_draft_and_cannot_be_approved(
    client: TestClient, db_engine: Engine
) -> None:
    s = setup(client, db_engine)
    resp = decide(client, s, decision="REJECT", note="needs work")
    assert resp.status_code == 201, resp.text
    assert resp.json()["decision"] == "REJECT"
    assert state(db_engine, s.ref["id"]) == ("DRAFT", 2)
    with db_engine.begin() as conn:
        reason: Any = conn.execute(
            text("SELECT reason FROM audit_records WHERE action = 'reference.rejected'")
        ).scalar_one()
    assert reason == "needs work"
    again = decide(client, s, etag=resp.headers["ETag"])
    assert again.status_code == 409
    assert again.json()["code"] == "REFERENCE_STATE_INVALID"
    assert again.json()["details"] == {"state": "DRAFT"}


def test_reject_does_not_need_a_ready_source(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    set_source_state(db_engine, s.src, "REJECTED")
    assert decide(client, s, decision="REJECT").status_code == 201
    assert state(db_engine, s.ref["id"]) == ("DRAFT", 2)


def set_source_state(engine: Engine, src: uuid.UUID, st: str) -> None:
    with engine.begin() as conn:
        conn.execute(
            text("UPDATE source_revisions SET state = :s WHERE id = :i"), {"s": st, "i": src}
        )


@pytest.mark.parametrize("who", ["owner", "creator"])
def test_dual_control(client: TestClient, db_engine: Engine, who: str) -> None:
    s = setup(client, db_engine)
    grant(db_engine, s.w.tenant, s.w.project, s.w.user)
    if who == "owner":
        with db_engine.begin() as conn:
            conn.execute(text("UPDATE project_references SET owner_id = :o"), {"o": s.approver})
        sub = s.approver_sub
    else:
        sub = s.creator_sub
    before = counts(db_engine)
    resp = decide(client, s, sub=sub, etag='"stale"')
    assert resp.status_code == 403
    assert resp.json()["code"] == "FORBIDDEN"
    assert resp.json()["details"] == {"reason": "DUAL_CONTROL"}
    assert counts(db_engine) == before
    assert state(db_engine, s.ref["id"]) == ("IN_REVIEW", 1)


@pytest.mark.parametrize("role", ["PROJECT_MANAGER", "ENGINEER"])
def test_no_grant_is_forbidden_even_for_a_manager(
    client: TestClient, db_engine: Engine, role: str
) -> None:
    s = setup(client, db_engine, granted=False)
    other, sub = user(db_engine, s.w.tenant)
    member(db_engine, s.w.tenant, s.w.project, other, role)
    before = counts(db_engine)
    resp = decide(client, s, sub=sub)
    assert resp.status_code == 403
    assert counts(db_engine) == before


def test_if_match_missing_and_stale(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    before = counts(db_engine)
    assert decide(client, s, etag=False).status_code == 428
    stale = decide(client, s, etag=make_etag("reference", s.ref["id"], 9))
    assert stale.status_code == 409
    assert stale.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert stale.json()["details"] == {"currentRevision": 1}
    assert counts(db_engine) == before


def test_revision_mismatch(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    before = counts(db_engine)
    resp = decide(client, s, revisionId=str(uuid.uuid4()))
    assert resp.status_code == 409
    assert resp.json()["code"] == "REFERENCE_REVISION_MISMATCH"
    assert counts(db_engine) == before


def test_source_no_longer_ready(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    set_source_state(db_engine, s.src, "REJECTED")
    before = counts(db_engine)
    resp = decide(client, s)
    assert resp.status_code == 409
    assert resp.json()["code"] == "SOURCE_NOT_READY"
    assert counts(db_engine) == before
    assert state(db_engine, s.ref["id"]) == ("IN_REVIEW", 1)


@pytest.mark.parametrize("st", ["ARCHIVED", "SUPERSEDED", "APPROVED_ACTIVE"])
def test_reference_not_in_review(client: TestClient, db_engine: Engine, st: str) -> None:
    s = setup(client, db_engine)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_references SET state = :s, archive_reason = :r"),
            {"s": st, "r": "old" if st == "ARCHIVED" else None},
        )
    before = counts(db_engine)
    resp = decide(client, s)
    assert resp.status_code == 409
    assert resp.json()["code"] == "REFERENCE_STATE_INVALID"
    assert resp.json()["details"] == {"state": st}
    assert counts(db_engine) == before


def test_reference_in_another_project_is_not_found(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    other = project(db_engine, s.w.tenant)
    member(db_engine, s.w.tenant, other, s.approver, "VIEWER")
    grant(db_engine, s.w.tenant, other, s.approver)
    resp = decide(client, s, project_id=other)
    assert resp.status_code == 404
    assert resp.json()["code"] == "NOT_FOUND"
    assert counts(db_engine) == (0, 1)


def test_archived_project(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now()"))
    resp = decide(client, s)
    assert resp.status_code == 409
    assert resp.json()["code"] == "PROJECT_ARCHIVED"


def test_revoked_membership_is_rechecked_under_the_lock(
    client: TestClient, db_engine: Engine
) -> None:
    s = setup(client, db_engine)
    scope = ProjectScope(s.w.tenant, s.w.project, s.approver, frozenset({"technical.approve"}))
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET active = false WHERE user_id = :u"),
            {"u": s.approver},
        )
    body = {"decision": "APPROVE", "revisionId": s.ref["sourceRevisionId"], "note": "n"}
    with pytest.raises(AppError) as err, SqlUnitOfWork(db_engine) as uow:
        approve_reference(uow, scope, uuid.UUID(s.ref["id"]), body, s.ref["etag"], uuid.uuid4())
    assert err.value.status == 404
    assert counts(db_engine) == (0, 1)


def test_idempotent_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    s = setup(client, db_engine)
    key = str(uuid.uuid4())
    first = decide(client, s, key=key)
    again = decide(client, s, key=key)
    assert (first.status_code, again.status_code) == (201, 201)
    assert again.json() == first.json()
    assert again.headers["ETag"] == first.headers["ETag"]
    assert counts(db_engine)[0] == 1
    other = decide(client, s, key=key, note="different")
    assert other.status_code == 409
    assert other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def blocked_count(engine: Engine) -> int:
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        n: Any = conn.execute(
            text(
                "SELECT count(*) FROM pg_stat_activity "
                "WHERE cardinality(pg_blocking_pids(pid)) > 0 AND pid <> pg_backend_pid()"
            )
        ).scalar_one()
    return int(n)


def test_concurrent_approvals_with_one_etag_yield_one_winner(
    client: TestClient, db_engine: Engine
) -> None:
    s = setup(client, db_engine)
    with db_engine.connect() as holder:
        holder.execute(
            text("SELECT 1 FROM project_references WHERE id = :i FOR UPDATE"),
            {"i": s.ref["id"]},
        )
        with ThreadPoolExecutor(2) as pool:
            futures = [pool.submit(decide, client, s) for _ in range(2)]
            deadline = time.monotonic() + 15
            try:
                while blocked_count(db_engine) < 2:
                    assert time.monotonic() < deadline, "requests never blocked on the row lock"
            finally:
                holder.commit()
        results = [f.result(timeout=30) for f in futures]
    assert sorted(r.status_code for r in results) == [201, 409]
    loser = next(r for r in results if r.status_code == 409)
    assert loser.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert counts(db_engine)[0] == 1

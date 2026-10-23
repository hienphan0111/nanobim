"""createReference on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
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
from tests.test_documents_repo import _source
from tests.test_sources_repo import World


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def setup(engine: Engine, role: str = "ENGINEER") -> tuple[World, str]:
    w = World(engine)
    w.tenant = tenant(engine)
    w.user, sub = user(engine, w.tenant)
    w.project = project(engine, w.tenant)
    member(engine, w.tenant, w.project, w.user, role)
    return w, sub


def source(w: World, state: str = "READY", project_id: uuid.UUID | None = None) -> uuid.UUID:
    src = _source(w, project_id, {"pages": [{"index": 0}]})
    with w.engine.begin() as conn:
        conn.execute(
            text("UPDATE source_revisions SET state = :s WHERE id = :i"), {"s": state, "i": src.id}
        )
    return src.id


def body(w: World, src: uuid.UUID, **extra: Any) -> dict[str, Any]:
    return {
        "sourceRevisionId": str(src),
        "code": "STD-1",
        "title": "Standard",
        "category": "standard",
        "ownerId": str(w.user),
        **extra,
    }


def post(
    client: TestClient, pid: uuid.UUID, sub: str, payload: Any, key: str | None = None
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/projects/{pid}/references",
        json=payload,
        headers={**token(sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def rows(engine: Engine) -> tuple[int, int]:
    with engine.begin() as conn:
        refs: Any = conn.execute(text("SELECT count(*) FROM project_references")).scalar_one()
        audits: Any = conn.execute(
            text("SELECT count(*) FROM audit_records WHERE action = 'reference.created'")
        ).scalar_one()
    return int(refs), int(audits)


def error_path(resp: httpx.Response) -> str | None:
    errors = resp.json().get("errors") or resp.json().get("fieldErrors") or []
    return None if not errors else str(errors[0]["path"])


def test_creates_an_in_review_reference(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    resp = post(client, w.project, sub, body(w, src, code="  STD-1  ", discipline="arch"))
    conforms(client, "createReference", resp)
    assert resp.status_code == 201, resp.text
    ref = resp.json()
    assert (ref["state"], ref["revision"], ref["code"]) == ("IN_REVIEW", 1, "STD-1")
    assert ref["sourceRevisionId"] == str(src)
    assert resp.headers["ETag"] == ref["etag"] == make_etag("reference", ref["id"], 1)
    assert rows(db_engine) == (1, 1)
    with db_engine.begin() as conn:
        created_by: Any = conn.execute(
            text("SELECT created_by FROM project_references")
        ).scalar_one()
        audit = conn.execute(
            text("SELECT entity_id, entity_revision FROM audit_records WHERE action = :a"),
            {"a": "reference.created"},
        ).one()
    assert created_by == w.user
    assert (str(audit[0]), audit[1]) == (ref["id"], 1)
    listed = client.get(f"/v2/projects/{w.project}/references", headers=token(sub))
    assert listed.json()["items"] == [ref]


def test_same_source_may_back_several_references(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    assert post(client, w.project, sub, body(w, src, code="A")).status_code == 201
    assert post(client, w.project, sub, body(w, src, code="B")).status_code == 201


def test_concurrent_creates_with_one_code_yield_one_winner(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    barrier = Barrier(2)

    def attempt() -> httpx.Response:
        barrier.wait()
        return post(client, w.project, sub, body(w, src))

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: attempt(), range(2)))
    assert sorted(r.status_code for r in results) == [201, 409]
    loser = next(r for r in results if r.status_code == 409)
    assert loser.json()["code"] == "REFERENCE_CODE_CONFLICT"
    assert rows(db_engine) == (1, 1)


def test_duplicate_open_code_is_normalized_and_active_code_is_a_replacement(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    assert post(client, w.project, sub, body(w, src, code="Std-1")).status_code == 201
    dup = post(client, w.project, sub, body(w, src, code=" STD-1 "))
    assert dup.status_code == 409
    assert dup.json()["code"] == "REFERENCE_CODE_CONFLICT"
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE project_references SET state = 'APPROVED_ACTIVE'"))
    assert post(client, w.project, sub, body(w, src, code="std-1")).status_code == 201
    assert rows(db_engine) == (2, 2)


def test_source_missing_or_in_another_project_or_tenant(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    other = project(db_engine, w.tenant)
    elsewhere = source(w, project_id=other)
    foreign = source(World(db_engine))
    for src in (uuid.uuid4(), elsewhere, foreign):
        resp = post(client, w.project, sub, body(w, src))
        assert resp.status_code == 422
        assert resp.json()["code"] == "SOURCE_NOT_FOUND"
        assert error_path(resp) == "/sourceRevisionId"
    assert rows(db_engine) == (0, 0)


@pytest.mark.parametrize("state", ["QUARANTINED", "PROCESSING", "REJECTED"])
def test_source_not_ready(client: TestClient, db_engine: Engine, state: str) -> None:
    w, sub = setup(db_engine)
    resp = post(client, w.project, sub, body(w, source(w, state=state)))
    assert resp.status_code == 409
    assert resp.json()["code"] == "SOURCE_NOT_READY"
    assert resp.json()["details"] == {"state": state}
    assert rows(db_engine) == (0, 0)


def test_owner_must_be_an_active_writer(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    viewer, _ = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.project, viewer, "VIEWER")
    outsider, _ = user(db_engine, w.tenant)
    for owner in (viewer, outsider, uuid.uuid4()):
        resp = post(client, w.project, sub, body(w, src, ownerId=str(owner)))
        assert resp.status_code == 422
        assert resp.json()["code"] == "OWNER_NOT_ELIGIBLE"
        assert error_path(resp) == "/ownerId"
    assert rows(db_engine) == (0, 0)


@pytest.mark.parametrize("field", ["code", "title"])
def test_blank_code_or_title(client: TestClient, db_engine: Engine, field: str) -> None:
    w, sub = setup(db_engine)
    resp = post(client, w.project, sub, body(w, source(w), **{field: "   "}))
    assert resp.status_code == 422
    errors = resp.json().get("errors") or resp.json().get("fieldErrors")
    assert (errors[0]["path"], errors[0]["code"]) == (f"/{field}", "minLength")
    assert rows(db_engine) == (0, 0)


def test_invalid_body_is_400(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    resp = post(client, w.project, sub, {"code": "X"})
    assert resp.status_code == 400
    assert rows(db_engine) == (0, 0)


def test_idempotent_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    key = str(uuid.uuid4())
    first = post(client, w.project, sub, body(w, src), key)
    again = post(client, w.project, sub, body(w, src), key)
    assert (first.status_code, again.status_code) == (201, 201)
    assert again.json() == first.json()
    assert again.headers["ETag"] == first.headers["ETag"]
    assert rows(db_engine) == (1, 1)
    other = post(client, w.project, sub, body(w, src, title="Other"), key)
    assert other.status_code == 409
    assert other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_viewer_forbidden_and_non_member_not_found(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine, role="VIEWER")
    src = source(w)
    assert post(client, w.project, sub, body(w, src)).status_code == 403
    _, stranger = user(db_engine, w.tenant)
    assert post(client, w.project, stranger, body(w, src)).status_code == 404
    assert rows(db_engine) == (0, 0)


def test_archived_project(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = source(w)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": w.project}
        )
    resp = post(client, w.project, sub, body(w, src))
    assert resp.status_code == 409
    assert resp.json()["code"] == "PROJECT_ARCHIVED"
    assert rows(db_engine) == (0, 0)


def test_revoked_membership_is_rechecked_under_the_lock(db_engine: Engine) -> None:
    from nanobim_backend.app.authorization import ProjectScope
    from nanobim_backend.app.errors import AppError
    from nanobim_backend.app.references import create_reference

    w, _ = setup(db_engine)
    src = source(w)
    scope = ProjectScope(w.tenant, w.project, w.user, frozenset({"member.write"}))
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET active = false WHERE user_id = :u"),
            {"u": w.user},
        )
    with pytest.raises(AppError) as err, SqlUnitOfWork(db_engine) as uow:
        create_reference(uow, scope, body(w, src), uuid.uuid4())
    assert err.value.status == 404
    assert rows(db_engine) == (0, 0)

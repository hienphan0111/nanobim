"""updateProject and archiveProject on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.projects import archive_project, update_project
from nanobim_backend.domain.capabilities import PROJECT_MANAGE
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def setup(engine: Engine, role: str = "PROJECT_MANAGER") -> tuple[uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    return t, pid, sub


def url(pid: uuid.UUID, suffix: str = "") -> str:
    return f"/v2/projects/{pid}{suffix}"


def etag_of(client: TestClient, pid: uuid.UUID, sub: str) -> str:
    return str(client.get(url(pid), headers=token(sub)).headers["ETag"])


def send(
    client: TestClient,
    method: str,
    path: str,
    sub: str,
    payload: Any,
    etag: str | None,
    key: uuid.UUID | None = None,
) -> httpx.Response:
    headers = {**token(sub), "Idempotency-Key": str(key or uuid.uuid4())}
    if etag is not None:
        headers["If-Match"] = etag
    resp: httpx.Response = client.request(method, path, json=payload, headers=headers)
    return resp


def update(
    client: TestClient,
    pid: uuid.UUID,
    sub: str,
    payload: Any,
    etag: str | None,
    key: uuid.UUID | None = None,
) -> httpx.Response:
    return send(client, "PATCH", url(pid), sub, payload, etag, key)


def archive(
    client: TestClient, pid: uuid.UUID, sub: str, etag: str | None, key: uuid.UUID | None = None
) -> httpx.Response:
    return send(client, "POST", url(pid, "/archive"), sub, {"reason": "done"}, etag, key)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def rows(engine: Engine, query: str, **params: object) -> list[Any]:
    with engine.connect() as conn:
        return list(conn.execute(text(query), params))


def audits(engine: Engine, pid: uuid.UUID, action: str) -> list[Any]:
    return rows(
        engine,
        "SELECT entity_revision, reason FROM audit_records WHERE project_id = :p AND action = :a",
        p=pid,
        a=action,
    )


def revision(engine: Engine, pid: uuid.UUID) -> int:
    return int(rows(engine, "SELECT revision FROM projects WHERE id = :p", p=pid)[0][0])


def test_update_with_current_etag(client: TestClient, db_engine: Engine) -> None:
    _, pid, sub = setup(db_engine)
    etag = etag_of(client, pid, sub)
    resp = update(client, pid, sub, {"name": "Renamed", "phase": "P1"}, etag)
    assert resp.status_code == 200
    conforms(client, "updateProject", resp)
    assert resp.json()["name"] == "Renamed" and resp.json()["revision"] == 2
    assert resp.headers["ETag"] != etag
    assert resp.headers["ETag"] == etag_of(client, pid, sub)
    assert [r[0] for r in audits(db_engine, pid, "updateProject")] == [2]


def test_update_and_archive_keep_the_project_scope_id(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, sub = setup(db_engine)
    scope_sql = "SELECT id::text FROM settings_scopes WHERE kind = 'PROJECT' AND owner_id = :p"
    expected = rows(db_engine, scope_sql, p=pid)[0][0]
    updated = update(client, pid, sub, {"name": "Renamed"}, etag_of(client, pid, sub))
    assert updated.status_code == 200 and updated.json()["settingsScopeId"] == expected
    archived = archive(client, pid, sub, updated.headers["ETag"])
    assert archived.status_code == 200 and archived.json()["settingsScopeId"] == expected
    assert client.get(url(pid), headers=token(sub)).json()["settingsScopeId"] == expected


def test_noop_update_still_bumps_revision_and_audits(client: TestClient, db_engine: Engine) -> None:
    _, pid, sub = setup(db_engine)
    resp = update(client, pid, sub, {"name": "n"}, etag_of(client, pid, sub))
    assert resp.status_code == 200 and resp.json()["revision"] == 2
    assert len(audits(db_engine, pid, "updateProject")) == 1


def test_stale_and_missing_if_match(client: TestClient, db_engine: Engine) -> None:
    _, pid, sub = setup(db_engine)
    assert update(client, pid, sub, {"name": "x"}, None).status_code == 428
    stale = update(client, pid, sub, {"name": "x"}, '"stale"')
    assert stale.status_code == 409
    assert stale.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert stale.json()["details"]["currentRevision"] == 1
    assert revision(db_engine, pid) == 1 and not audits(db_engine, pid, "updateProject")


def test_concurrent_updates_one_wins(client: TestClient, db_engine: Engine) -> None:
    _, pid, sub = setup(db_engine)
    etag = etag_of(client, pid, sub)

    def go(name: str) -> httpx.Response:
        return update(client, pid, sub, {"name": name}, etag)

    with ThreadPoolExecutor(2) as pool:
        won, lost = sorted(pool.map(go, ["a", "b"]), key=lambda r: r.status_code)
    assert (won.status_code, lost.status_code) == (200, 409)
    assert lost.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert lost.json()["details"]["currentRevision"] == 2
    assert revision(db_engine, pid) == 2
    assert len(audits(db_engine, pid, "updateProject")) == 1


def test_engineer_is_403_and_non_member_404(client: TestClient, db_engine: Engine) -> None:
    t, pid, eng = setup(db_engine, "ENGINEER")
    etag = etag_of(client, pid, eng)
    assert update(client, pid, eng, {"name": "x"}, etag).status_code == 403
    assert archive(client, pid, eng, etag).status_code == 403
    _, outsider = user(db_engine, t)
    assert update(client, pid, outsider, {"name": "x"}, etag).status_code == 404
    assert revision(db_engine, pid) == 1


def test_validation(client: TestClient, db_engine: Engine) -> None:
    t, pid, sub = setup(db_engine)
    etag = etag_of(client, pid, sub)
    empty = update(client, pid, sub, {}, etag)
    assert empty.status_code == 400 and empty.json()["code"] == "VALIDATION_FAILED"
    assert update(client, pid, sub, {"startDate": "2026-05-01"}, etag).status_code == 200
    etag = etag_of(client, pid, sub)
    early = update(client, pid, sub, {"endDate": "2026-04-01"}, etag)
    assert early.status_code == 422
    conforms(client, "updateProject", early)
    assert update(client, pid, sub, {"timezone": "Mars/Base"}, etag).status_code == 422
    inactive, _ = user(db_engine, t)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE users SET active = false WHERE id = :u"), {"u": inactive})
    assert update(client, pid, sub, {"ownerId": str(inactive)}, etag).status_code == 422
    assert revision(db_engine, pid) == 2


def test_code_conflict(client: TestClient, db_engine: Engine) -> None:
    t, pid, sub = setup(db_engine)
    other = project(db_engine, t)
    code = rows(db_engine, "SELECT code FROM projects WHERE id = :p", p=other)[0][0]
    resp = update(client, pid, sub, {"code": code.upper()}, etag_of(client, pid, sub))
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_CODE_CONFLICT"
    assert revision(db_engine, pid) == 1


def test_archive_blocks_mutations_but_not_reads(client: TestClient, db_engine: Engine) -> None:
    _, pid, sub = setup(db_engine)
    etag = etag_of(client, pid, sub)
    resp = archive(client, pid, sub, etag)
    assert resp.status_code == 200 and resp.json()["archived"] is True
    conforms(client, "archiveProject", resp)
    assert audits(db_engine, pid, "archiveProject") == [(2, "done")]
    assert rows(db_engine, "SELECT archived_at FROM projects WHERE id = :p", p=pid)[0][0]
    new = resp.headers["ETag"]
    for again in (
        update(client, pid, sub, {"name": "x"}, new),
        archive(client, pid, sub, new),
        send(client, "POST", url(pid, f"/jobs/{uuid.uuid4()}/cancel"), sub, {"reason": "r"}, '"x"'),
    ):
        assert again.status_code == 409 and again.json()["code"] == "PROJECT_ARCHIVED"
    assert client.get(url(pid), headers=token(sub)).status_code == 200
    assert client.get(url(pid, "/audit"), headers=token(sub)).status_code == 200


def test_replay_returns_stored_response_after_etag_moved(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, sub = setup(db_engine)
    etag = etag_of(client, pid, sub)
    key = uuid.uuid4()
    first = update(client, pid, sub, {"name": "once"}, etag, key)
    second = update(client, pid, sub, {"name": "once"}, etag, key)
    assert second.status_code == 200 and second.json() == first.json()
    assert second.headers["ETag"] == first.headers["ETag"]
    assert revision(db_engine, pid) == 2 and len(audits(db_engine, pid, "updateProject")) == 1


def stale_scope(t: uuid.UUID, pid: uuid.UUID, sub_user: uuid.UUID) -> ProjectScope:
    return ProjectScope(t, pid, sub_user, frozenset({PROJECT_MANAGE}))


def run(engine: Engine, scope: ProjectScope, archiving: bool) -> AppError | None:
    uow = SqlUnitOfWork(engine)
    etag = make_etag("project", str(scope.project_id), 1)
    try:
        with uow:
            if archiving:
                archive_project(uow, scope, etag, "r", uuid.uuid4())
            else:
                update_project(uow, scope, etag, {"name": "late"}, uuid.uuid4())
    except AppError as exc:
        return exc
    return None


def test_revocation_after_authorizing_writes_nothing(db_engine: Engine) -> None:
    t, pid, _ = setup(db_engine)
    uid = rows(db_engine, "SELECT user_id FROM project_memberships WHERE project_id = :p", p=pid)[
        0
    ][0]
    scope = stale_scope(t, pid, uid)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET roles = '{VIEWER}' WHERE project_id = :p"),
            {"p": pid},
        )
    for archiving in (False, True):
        err = run(db_engine, scope, archiving)
        assert err is not None and err.status == 403
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE project_memberships SET active = false"), {})
    for archiving in (False, True):
        err = run(db_engine, scope, archiving)
        assert err is not None and err.status == 404
    assert revision(db_engine, pid) == 1
    assert not audits(db_engine, pid, "updateProject") + audits(db_engine, pid, "archiveProject")


def test_concurrent_archive_gives_project_archived(db_engine: Engine) -> None:
    t, pid, _ = setup(db_engine)
    uid = rows(db_engine, "SELECT user_id FROM project_memberships WHERE project_id = :p", p=pid)[
        0
    ][0]
    scope = stale_scope(t, pid, uid)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": pid})
    for archiving in (False, True):
        err = run(db_engine, scope, archiving)
        assert err is not None and err.code == "PROJECT_ARCHIVED"
    assert revision(db_engine, pid) == 1

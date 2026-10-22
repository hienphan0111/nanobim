"""getSettings through a real PostgreSQL: per-kind authorization, ETag and effectiveHash."""

from __future__ import annotations

import hashlib
import json
import uuid

from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine

from nanobim_backend.domain.etag import make_etag
from nanobim_backend.domain.settings import effective_hash
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import member, tenant, token, user
from tests.test_projects_read import app_client, check, make_project

__all__ = ["app_client"]


def scope(
    engine: Engine, tid: uuid.UUID, kind: str, owner: uuid.UUID, values: object = None
) -> uuid.UUID:
    with SqlUnitOfWork(engine) as uow:
        row = uow.settings_scopes.ensure(tid, kind, owner)
        if values is not None:
            uow.settings_scopes.update_values(tid, row.id, values, 2)  # type: ignore[arg-type]
        return row.id


def test_owner_reads_user_scope_others_get_identical_404(
    app_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    _, other_sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid, {"b": 1, "a": "x"})
    resp = app_client.get(f"/v2/settings/{sid}", headers=token(sub))
    assert resp.status_code == 200
    check(app_client, resp, "getSettings")
    body = resp.json()
    assert body["values"] == [
        {"key": "a", "value": "x", "origin": "USER"},
        {"key": "b", "value": 1, "origin": "USER"},
    ]
    assert body["credentialRefs"] == [] and body["revision"] == 2
    assert resp.headers["ETag"] == make_etag("settings", str(sid), 2)
    assert body["effectiveHash"] == effective_hash(body["values"])
    foreign = app_client.get(f"/v2/settings/{sid}", headers=token(other_sub))
    missing = app_client.get(f"/v2/settings/{uuid.uuid4()}", headers=token(other_sub))
    assert foreign.status_code == missing.status_code == 404

    def strip(r: Response) -> dict[str, object]:
        return {k: v for k, v in r.json().items() if k != "correlationId"}

    assert strip(foreign) == strip(missing)


def test_tenant_scope_readable_by_member_not_across_tenants(
    app_client: TestClient, db_engine: Engine
) -> None:
    t, other = tenant(db_engine), tenant(db_engine)
    _, sub = user(db_engine, t)
    sid = scope(db_engine, t, "TENANT", t, {"k": True})
    resp = app_client.get(f"/v2/settings/{sid}", headers=token(sub))
    assert resp.status_code == 200
    assert resp.json()["values"] == [{"key": "k", "value": True, "origin": "TENANT"}]
    foreign = scope(db_engine, other, "TENANT", other)
    assert app_client.get(f"/v2/settings/{foreign}", headers=token(sub)).status_code == 404


def test_project_scope_membership_and_capability(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    pid = make_project(db_engine, t, "P1", archived=True)
    sid = scope(db_engine, t, "PROJECT", pid)
    viewer, viewer_sub = user(db_engine, t)
    member(db_engine, t, pid, viewer, "VIEWER")
    _, outsider_sub = user(db_engine, t)
    inactive, inactive_sub = user(db_engine, t)
    member(db_engine, t, pid, inactive, "PROJECT_MANAGER", active=False)
    resp = app_client.get(f"/v2/settings/{sid}", headers=token(viewer_sub))
    assert resp.status_code == 200
    assert resp.json()["values"] == []
    assert app_client.get(f"/v2/settings/{sid}", headers=token(outsider_sub)).status_code == 404
    assert app_client.get(f"/v2/settings/{sid}", headers=token(inactive_sub)).status_code == 404


def test_malformed_scope_id(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    for raw in ("nope", uuid.uuid4().hex):
        resp = app_client.get(f"/v2/settings/{raw}", headers=token(sub))
        assert resp.status_code == 400
        assert resp.json()["code"] == "VALIDATION_FAILED"
        assert resp.json()["fieldErrors"][0]["path"] == "/path/scopeId"


def test_credential_refs_always_empty(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid, {"credentialRefs": "x"})
    assert app_client.get(f"/v2/settings/{sid}", headers=token(sub)).json()["credentialRefs"] == []


def test_effective_hash() -> None:
    assert effective_hash([]) == hashlib.sha256(b"[]").hexdigest()
    one: list[dict[str, object]] = [{"key": "k", "value": "é", "origin": "USER"}]
    reordered: list[dict[str, object]] = [{"origin": "USER", "value": "é", "key": "k"}]
    assert effective_hash(one) == effective_hash(reordered)
    expected = json.dumps(one, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    assert effective_hash(one) == hashlib.sha256(expected.encode()).hexdigest()

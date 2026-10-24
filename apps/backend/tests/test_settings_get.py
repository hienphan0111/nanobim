"""getSettings through a real PostgreSQL: per-kind authorization, ETag and effectiveHash."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Mapping
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine

from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.settings import authorize_scope
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.domain.provider_credentials import format_ref
from nanobim_backend.domain.settings import effective_hash, public_values
from nanobim_backend.infra.credential_cipher import AesGcmCredentialCipher
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, member, tenant, token, user
from tests.test_projects_read import app_client, check, make_project

__all__ = ["app_client"]


def scope(
    engine: Engine,
    tid: uuid.UUID,
    kind: str,
    owner: uuid.UUID,
    values: Mapping[str, object] | None = None,
) -> uuid.UUID:
    with SqlUnitOfWork(engine) as uow:
        row = uow.settings_scopes.ensure(tid, kind, owner)
        if values is not None:
            uow.settings_scopes.update_values(tid, row.id, values, 2)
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


def test_tenant_reads_attached_ref_others_stay_empty(
    app_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    sid = scope(db_engine, t, "TENANT", t)
    usid = scope(db_engine, t, "USER", uid)
    cipher = AesGcmCredentialCipher(bytes(range(32)), "k1")
    with SqlUnitOfWork(db_engine, cipher) as uow:
        row = uow.provider_credentials.insert(t, "anthropic", "sk-x", uid, NOW)
        uow.provider_credentials.attach(t, sid, [row.id])
    resp = app_client.get(f"/v2/settings/{sid}", headers=token(sub))
    assert resp.json()["credentialRefs"] == [format_ref(row.id)]
    check(app_client, resp, "getSettings")
    assert "anthropic" not in resp.text
    assert app_client.get(f"/v2/settings/{usid}", headers=token(sub)).json()["credentialRefs"] == []


def test_inactive_user_cannot_read_tenant_scope(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t, active=False)
    sid = scope(db_engine, t, "TENANT", t)
    resp = app_client.get(f"/v2/settings/{sid}", headers=token(sub))
    assert resp.status_code == 401
    assert resp.json()["code"] == "UNAUTHENTICATED"
    check(app_client, resp, "getSettings")


def test_tenant_write_requires_current_org_admin_role(db_engine: Engine) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    sid = scope(db_engine, t, "TENANT", t)
    caller = Principal(ISSUER, sub, None, NOW)
    admin = replace(caller, realm_roles=frozenset({"nanobim-org-admin"}))
    assert authorize_scope(SqlUnitOfWork(db_engine), admin, sid, write=True).id == sid
    with pytest.raises(AppError) as denied:
        authorize_scope(SqlUnitOfWork(db_engine), caller, sid, write=True)
    assert (denied.value.status, denied.value.code) == (403, "FORBIDDEN")


@pytest.mark.parametrize(
    ("role", "active", "expected"),
    [
        ("PROJECT_MANAGER", True, 200),
        ("VIEWER", True, 403),
        ("PROJECT_MANAGER", False, 404),
        (None, True, 404),
    ],
)
def test_project_write_requires_active_manager_membership(
    db_engine: Engine, role: str | None, active: bool, expected: int
) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = make_project(db_engine, t, "WRITE")
    sid = scope(db_engine, t, "PROJECT", pid)
    if role is not None:
        member(db_engine, t, pid, uid, role, active=active)
    # Org administration must not bypass project membership or project.manage.
    caller = Principal(ISSUER, sub, None, NOW, realm_roles=frozenset({"nanobim-org-admin"}))
    if expected == 200:
        assert authorize_scope(SqlUnitOfWork(db_engine), caller, sid, write=True).id == sid
    else:
        with pytest.raises(AppError) as denied:
            authorize_scope(SqlUnitOfWork(db_engine), caller, sid, write=True)
        assert denied.value.status == expected
        assert denied.value.code == ("FORBIDDEN" if expected == 403 else "NOT_FOUND")


def test_user_write_requires_owner(db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    _, other_sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid)
    owner = Principal(ISSUER, sub, None, NOW)
    assert authorize_scope(SqlUnitOfWork(db_engine), owner, sid, write=True).id == sid
    other = replace(owner, subject=other_sub, realm_roles=frozenset({"nanobim-org-admin"}))
    with pytest.raises(AppError) as denied:
        authorize_scope(SqlUnitOfWork(db_engine), other, sid, write=True)
    assert (denied.value.status, denied.value.code) == (404, "NOT_FOUND")


def test_effective_hash() -> None:
    assert effective_hash([]) == hashlib.sha256(b"[]").hexdigest()
    one: list[dict[str, object]] = [{"key": "k", "value": "é", "origin": "USER"}]
    reordered: list[dict[str, object]] = [{"origin": "USER", "value": "é", "key": "k"}]
    assert effective_hash(one) == effective_hash(reordered)
    expected = json.dumps(one, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    assert effective_hash(one) == hashlib.sha256(expected.encode()).hexdigest()


def test_effective_hash_stable_across_stored_key_order() -> None:
    first = public_values("USER", {"b": True, "a": "é"})
    second = public_values("USER", {"a": "é", "b": True})
    canonical = '[{"key":"a","origin":"USER","value":"é"},{"key":"b","origin":"USER","value":true}]'
    expected = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    assert effective_hash(first) == effective_hash(second) == expected


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_effective_hash_rejects_nonfinite_numbers(value: float) -> None:
    with pytest.raises(ValueError):
        effective_hash([{"key": "k", "value": value, "origin": "USER"}])

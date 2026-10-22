"""getSourceDownload on real PostgreSQL with an in-memory object store."""

from __future__ import annotations

import logging
import uuid
from dataclasses import replace
from datetime import timedelta
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_sources_repo import SHA, _asset, _intent, _revision


class SpyStore(InMemoryObjectStore):
    def __init__(self) -> None:
        super().__init__(clock=lambda: NOW)
        self.presigned: list[str] = []

    def presign_get(self, key: str, *, expires_in: timedelta) -> str:
        self.presigned.append(key)
        return super().presign_get(key, expires_in=expires_in)


@pytest.fixture
def store() -> SpyStore:
    return SpyStore()


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine, store: SpyStore) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(
        settings,
        signing_keys=Keys(),
        uow_factory=lambda: SqlUnitOfWork(db_engine),
        object_store=store,
    )
    app.state.clock = lambda: NOW
    return TestClient(app)


def seed_revision(
    engine: Engine, t: uuid.UUID, pid: uuid.UUID, uid: uuid.UUID, state: str
) -> uuid.UUID:
    intent = _intent(t, pid, uid)
    asset = _asset(intent, intent.id)
    revision = replace(_revision(intent, asset.id), state=state)
    with SqlUnitOfWork(engine) as uow:
        uow.sources.insert_intent(intent)
        uow.sources.insert_asset_with_revision(asset, revision)
    return revision.id


def url(pid: uuid.UUID, rid: object) -> str:
    return f"/v2/projects/{pid}/source-revisions/{rid}/download"


def setup(engine: Engine, role: str = "VIEWER") -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    return t, pid, uid, sub


def test_ready_revision_gets_five_minute_grant(
    client: TestClient, db_engine: Engine, store: SpyStore, caplog: pytest.LogCaptureFixture
) -> None:
    t, pid, uid, sub = setup(db_engine)
    rid = seed_revision(db_engine, t, pid, uid, "READY")
    caplog.set_level(logging.DEBUG)
    resp = client.get(url(pid, rid), headers=token(sub))
    assert resp.status_code == 200, resp.text
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "getSourceDownload", resp)
    body: dict[str, Any] = resp.json()
    assert body["sourceRevisionId"] == str(rid)
    assert body["sha256"] == SHA
    assert (NOW + timedelta(minutes=5)).isoformat() == body["expiresAt"]
    query = parse_qs(urlsplit(body["downloadUrl"]).query)
    assert query["method"] == ["GET"]
    assert query["X-Amz-Expires"] == ["300"]
    assert query["expires"] == [str(int((NOW + timedelta(minutes=5)).timestamp()))]
    assert resp.headers["Cache-Control"] == "no-store"
    assert "ETag" not in resp.headers
    assert len(store.presigned) == 1
    assert all(body["downloadUrl"] not in r.getMessage() for r in caplog.records)


@pytest.mark.parametrize("state", ["QUARANTINED", "PROCESSING", "REJECTED"])
def test_not_ready_is_409_without_presign(
    client: TestClient, db_engine: Engine, store: SpyStore, state: str
) -> None:
    t, pid, uid, sub = setup(db_engine)
    rid = seed_revision(db_engine, t, pid, uid, state)
    resp = client.get(url(pid, rid), headers=token(sub))
    assert resp.status_code == 409
    assert resp.json()["code"] == "SOURCE_NOT_READY"
    assert resp.json()["details"] == {"state": state}
    assert store.presigned == []


def test_other_project_and_non_member_are_404(
    client: TestClient, db_engine: Engine, store: SpyStore
) -> None:
    t, pid, uid, sub = setup(db_engine)
    sibling = project(db_engine, t)
    member(db_engine, t, sibling, uid, "VIEWER")
    rid = seed_revision(db_engine, t, sibling, uid, "READY")
    assert client.get(url(pid, rid), headers=token(sub)).status_code == 404
    assert client.get(url(pid, uuid.uuid4()), headers=token(sub)).status_code == 404
    outsider, outsider_sub = user(db_engine, t)
    assert outsider != uid
    assert client.get(url(sibling, rid), headers=token(outsider_sub)).status_code == 404
    assert store.presigned == []


def test_malformed_revision_id_is_400(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    resp: httpx.Response = client.get(url(pid, "nope"), headers=token(sub))
    assert resp.status_code == 400
    assert resp.json()["fieldErrors"][0]["path"] == "/revisionId"


def test_other_tenant_revision_is_404_without_presign(
    client: TestClient, db_engine: Engine, store: SpyStore
) -> None:
    _, pid, _, sub = setup(db_engine)
    other_tenant = tenant(db_engine)
    other_user, _ = user(db_engine, other_tenant)
    other_project = project(db_engine, other_tenant)
    rid = seed_revision(db_engine, other_tenant, other_project, other_user, "READY")
    for requested_project in (pid, other_project):
        resp = client.get(url(requested_project, rid), headers=token(sub))
        assert resp.status_code == 404
        assert resp.json()["code"] == "NOT_FOUND"
        assert "details" not in resp.json()
    assert store.presigned == []


def test_revoked_membership_cannot_get_another_grant(
    client: TestClient, db_engine: Engine, store: SpyStore
) -> None:
    t, pid, uid, sub = setup(db_engine)
    rid = seed_revision(db_engine, t, pid, uid, "READY")
    assert client.get(url(pid, rid), headers=token(sub)).status_code == 200
    store.presigned.clear()
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET active = false "
                "WHERE tenant_id = :tenant AND project_id = :project AND user_id = :user"
            ),
            {"tenant": t, "project": pid, "user": uid},
        )
    resp = client.get(url(pid, rid), headers=token(sub))
    assert resp.status_code == 404
    assert resp.json()["code"] == "NOT_FOUND"
    assert store.presigned == []

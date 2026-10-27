"""listModels on real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import replace
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.api.main import create_app
from nanobim_backend.app.ports import ModelBindingRow
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import (
    ISSUER,
    NOW,
    Keys,
    member,
    project,
    tenant,
    token,
    user,
)
from tests.test_model_bindings_repo import _device

T0 = datetime(2026, 10, 27, 0, 0, tzinfo=UTC)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "listModels", resp)


class Ctx:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine
        self.tenant = tenant(engine)
        self.user, self.sub = user(engine, self.tenant)
        self.project = project(engine, self.tenant)
        self.device = _device(engine, self.tenant, self.user)

    def row(self, key: str, **overrides: object) -> ModelBindingRow:
        row = ModelBindingRow(
            id=uuid.uuid4(),
            tenant_id=self.tenant,
            project_id=self.project,
            document_key=key,
            identity_kind="CENTRAL",
            lineage_id=uuid.uuid4(),
            display_name="Tower",
            discipline=None,
            state="CLOSED",
            revision=1,
            bound_by_user_id=self.user,
            bound_by_device_id=self.device,
            created_at=T0,
        )
        # Tests override heterogeneous dataclass fields, which cannot share one value type.
        return replace(row, **overrides)  # type: ignore[arg-type]

    def store(self, *rows: ModelBindingRow) -> None:
        with SqlUnitOfWork(self.engine) as uow:
            for r in rows:
                uow.model_bindings.insert(r)


def setup(engine: Engine, role: str = "VIEWER") -> tuple[Ctx, str]:
    w = Ctx(engine)
    member(engine, w.tenant, w.project, w.user, role)
    return w, w.sub


def url(pid: uuid.UUID) -> str:
    return f"/v2/projects/{pid}/models"


def get(client: TestClient, sub: str, pid: uuid.UUID, **params: Any) -> httpx.Response:
    resp: httpx.Response = client.get(url(pid), params=params, headers=token(sub))
    return resp


def names(resp: httpx.Response) -> list[str]:
    assert resp.status_code == 200, resp.text
    return [i["displayName"] for i in resp.json()["items"]]


def test_identical_created_at_pages_in_id_desc(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    rows = [w.row(f"k{n}") for n in range(5)]
    w.store(*rows)
    expected = [str(r.id) for r in sorted(rows, key=lambda r: r.id, reverse=True)]
    seen: list[str] = []
    sizes: list[int] = []
    cursor: str | None = None
    while True:
        params: dict[str, Any] = {"limit": 2}
        if cursor:
            params["cursor"] = cursor
        resp = get(client, sub, w.project, **params)
        conforms(client, resp)
        body = resp.json()
        assert "snapshotToken" not in body
        sizes.append(len(body["items"]))
        seen += [i["id"] for i in body["items"]]
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert sizes == [2, 2, 1]
    assert seen == expected


def test_newest_first(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    w.store(
        w.row("a", display_name="old", created_at=T0),
        w.row("b", display_name="new", created_at=T0.replace(day=28)),
    )
    assert names(get(client, sub, w.project)) == ["new", "old"]


def test_other_project_and_tenant_excluded(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    other_project = project(db_engine, w.tenant)
    other_tenant = tenant(db_engine)
    foreign = project(db_engine, other_tenant)
    w.store(
        w.row("mine", display_name="mine"),
        w.row("p2", display_name="p2", project_id=other_project),
    )
    uid, _ = user(db_engine, other_tenant)
    with SqlUnitOfWork(db_engine) as uow:
        uow.model_bindings.insert(
            w.row(
                "t2",
                display_name="t2",
                tenant_id=other_tenant,
                project_id=foreign,
                bound_by_user_id=uid,
                bound_by_device_id=_device(db_engine, other_tenant, uid),
            )
        )
    assert names(get(client, sub, w.project)) == ["mine"]
    assert get(client, sub, foreign).status_code == 404


def test_q_escapes_like_and_ignores_case(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    w.store(
        w.row("1", display_name="Level 100% done"),
        w.row("2", display_name="Level 1000 done"),
        w.row("3", display_name="a_b"),
        w.row("4", display_name="axb"),
        w.row("5", display_name="xabcx"),
    )
    assert names(get(client, sub, w.project, q="100%")) == ["Level 100% done"]
    assert names(get(client, sub, w.project, q="a_b")) == ["a_b"]
    assert names(get(client, sub, w.project, q="ABC")) == ["xabcx"]
    assert len(names(get(client, sub, w.project, q=""))) == 5


def test_status_and_discipline(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    w.store(
        w.row("1", display_name="a", discipline="ARC", created_at=T0.replace(day=1)),
        w.row("2", display_name="b", discipline="STR", created_at=T0.replace(day=2)),
        w.row("3", display_name="c", discipline="STR", created_at=T0.replace(day=3)),
        w.row("4", display_name="d", discipline="ARC", created_at=T0.replace(day=4)),
    )
    assert len(names(get(client, sub, w.project, status="CLOSED"))) == 4
    stale = get(client, sub, w.project, status="STALE")
    conforms(client, stale)
    assert stale.json() == {"items": [], "nextCursor": None}
    bad = get(client, sub, w.project, status="FOO")
    assert bad.status_code == 422 and bad.json()["code"] == "VALIDATION_FAILED"
    first = get(client, sub, w.project, discipline="ARC", limit=1)
    assert names(first) == ["d"] and first.json()["nextCursor"]
    second = get(
        client, sub, w.project, discipline="ARC", limit=1, cursor=first.json()["nextCursor"]
    )
    assert names(second) == ["a"] and second.json()["nextCursor"] is None


def test_cursor_binding(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    w.store(w.row("1", discipline="ARC"), w.row("2", discipline="ARC"))
    cursor = get(client, sub, w.project, limit=1, discipline="ARC").json()["nextCursor"]
    assert cursor
    other_project = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other_project, w.user, "VIEWER")
    other_user, other_sub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.project, other_user, "VIEWER")
    attempts = [
        get(client, sub, w.project, limit=1, discipline="ARC", q="T", cursor=cursor),
        get(client, sub, w.project, limit=1, discipline="STR", cursor=cursor),
        get(client, sub, w.project, limit=1, discipline="ARC", status="CLOSED", cursor=cursor),
        get(client, sub, w.project, limit=1, cursor=cursor),
        get(client, sub, other_project, limit=1, discipline="ARC", cursor=cursor),
        get(client, other_sub, w.project, limit=1, discipline="ARC", cursor=cursor),
        get(client, sub, w.project, limit=1, discipline="ARC", cursor="garbage"),
    ]
    for resp in attempts:
        assert resp.status_code == 422 and resp.json()["code"] == "CURSOR_INVALID", resp.text
    ok = get(client, sub, w.project, limit=1, discipline="ARC", cursor=cursor)
    assert ok.status_code == 200


@pytest.mark.parametrize("params", [{"limit": "0"}, {"limit": "101"}, {"q": "x" * 201}])
def test_bounds_422(client: TestClient, db_engine: Engine, params: dict[str, str]) -> None:
    w, sub = setup(db_engine)
    resp = get(client, sub, w.project, **params)
    assert resp.status_code == 422 and resp.json()["code"] == "VALIDATION_FAILED"
    assert len(names(get(client, sub, w.project, q="x" * 200))) == 0


def test_archived_project_still_readable(client: TestClient, db_engine: Engine) -> None:
    w = Ctx(db_engine)
    pid = project(db_engine, w.tenant, archived=True)
    member(db_engine, w.tenant, pid, w.user, "VIEWER")
    resp = get(client, w.sub, pid)
    conforms(client, resp)
    assert resp.status_code == 200


def test_unauthenticated_and_non_member(client: TestClient, db_engine: Engine) -> None:
    w, _ = setup(db_engine)
    assert client.get(url(w.project)).status_code == 401
    _, stranger = user(db_engine, w.tenant)
    assert get(client, stranger, w.project).status_code == 404

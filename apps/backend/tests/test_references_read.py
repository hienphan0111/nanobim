"""listReferences on real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta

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
from tests.test_references_repo import _ref, _store
from tests.test_sources_repo import World

T0 = datetime(2026, 10, 23, 0, 0, tzinfo=UTC)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "listReferences", resp)


def setup(engine: Engine, role: str = "VIEWER") -> tuple[World, str]:
    w = World(engine)
    w.tenant = tenant(engine)
    w.user, sub = user(engine, w.tenant)
    w.project = project(engine, w.tenant)
    member(engine, w.tenant, w.project, w.user, role)
    return w, sub


def add(
    w: World,
    code: str,
    created_at: datetime = T0,
    project_id: uuid.UUID | None = None,
    **overrides: object,
) -> uuid.UUID:
    pid = project_id or w.project
    # Tests override heterogeneous dataclass fields, which cannot share one keyword value type.
    row = replace(
        _ref(w, _source(w, pid).id, code, created_at=created_at),
        project_id=pid,
        **overrides,  # type: ignore[arg-type]
    )
    _store(w, row)
    return row.id


def url(pid: uuid.UUID) -> str:
    return f"/v2/projects/{pid}/references"


def codes(resp: httpx.Response) -> list[str]:
    assert resp.status_code == 200, resp.text
    return [i["code"] for i in resp.json()["items"]]


def test_120_references_page_50_50_20_with_etags(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    for n in range(120):
        # every third row shares its created_at with the previous one
        add(w, f"R-{n:03}", T0 + timedelta(seconds=n // 3))
    seen: list[str] = []
    sizes: list[int] = []
    cursor: str | None = None
    while True:
        params = {**({"cursor": cursor} if cursor else {})}
        resp = client.get(url(w.project), params=params, headers=token(sub))
        conforms(client, resp)
        body = resp.json()
        assert "snapshotToken" not in body
        sizes.append(len(body["items"]))
        for item in body["items"]:
            assert item["etag"] == make_etag("reference", item["id"], item["revision"])
        seen += [i["id"] for i in body["items"]]
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert sizes == [50, 50, 20]
    assert len(set(seen)) == 120
    with db_engine.connect() as conn:
        expected: list[uuid.UUID] = list(
            conn.execute(
                text(
                    "SELECT id FROM project_references WHERE project_id = :p "
                    "ORDER BY created_at, id"
                ),
                {"p": w.project},
            ).scalars()
        )
    assert seen == [str(i) for i in expected]


def test_optional_fields_omitted_when_null(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    add(w, "BARE")
    add(
        w,
        "FULL",
        T0 + timedelta(seconds=1),
        discipline="STRUCT",
        effective_date=date(2026, 1, 2),
    )
    resp = client.get(url(w.project), headers=token(sub))
    conforms(client, resp)
    bare, full = resp.json()["items"]
    assert "discipline" not in bare and "effectiveDate" not in bare
    assert full["discipline"] == "STRUCT"
    assert full["effectiveDate"] == "2026-01-02"


@pytest.mark.parametrize("limit", ["0", "101"])
def test_limit_bounds(client: TestClient, db_engine: Engine, limit: str) -> None:
    w, sub = setup(db_engine)
    resp = client.get(url(w.project), params={"limit": limit}, headers=token(sub))
    assert resp.status_code == 400
    assert resp.json()["fieldErrors"][0]["path"] == "/query/limit"


def test_filters(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    add(w, "A-1", T0, title="Tang 50%_ mong", discipline="STRUCT")
    add(w, "A-2", T0 + timedelta(seconds=1), title="Tang 505 mong", state="APPROVED_ACTIVE")
    add(w, "SLAB-9", T0 + timedelta(seconds=2), title="Other", discipline="struct")
    add(
        w,
        "OLD",
        T0 + timedelta(seconds=3),
        title="Old",
        state="ARCHIVED",
        archive_reason="obsolete",
    )

    def get(**params: str) -> list[str]:
        resp = client.get(url(w.project), params=params, headers=token(sub))
        conforms(client, resp)
        return codes(resp)

    assert get() == ["A-1", "A-2", "SLAB-9", "OLD"]
    assert get(q="50%_") == ["A-1"]
    assert get(q="  slab ") == ["SLAB-9"]
    assert get(q="tang") == ["A-1", "A-2"]
    assert get(q="   ") == ["A-1", "A-2", "SLAB-9", "OLD"]
    assert get(status="ARCHIVED") == ["OLD"]
    assert get(status="APPROVED_ACTIVE") == ["A-2"]
    assert get(discipline="STRUCT") == ["A-1"]
    assert get(discipline="struct") == ["SLAB-9"]


@pytest.mark.parametrize(
    ("params", "path", "code"),
    [
        ({"status": "DONE"}, "/query/status", "enum"),
        ({"status": ""}, "/query/status", "enum"),
        ({"status": "archived"}, "/query/status", "enum"),
        ({"q": "x" * 201}, "/query/q", "maxLength"),
        ({"q": "x" * 200 + " "}, "/query/q", "maxLength"),
        ({"q": " " * 201}, "/query/q", "maxLength"),
    ],
)
def test_invalid_filters(
    client: TestClient, db_engine: Engine, params: dict[str, str], path: str, code: str
) -> None:
    w, sub = setup(db_engine)
    resp = client.get(url(w.project), params=params, headers=token(sub))
    assert resp.status_code == 400
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert [(e["path"], e["code"]) for e in resp.json()["fieldErrors"]] == [(path, code)]


def test_cursor_is_bound_to_filters_and_caller(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    for n in range(3):
        add(w, f"R-{n}", T0 + timedelta(seconds=n))
    cursor = client.get(url(w.project), params={"limit": "1"}, headers=token(sub)).json()[
        "nextCursor"
    ]
    assert cursor

    def reuse(headers: dict[str, str], **extra: str) -> httpx.Response:
        params: dict[str, str] = {"limit": "1", "cursor": str(cursor), **extra}
        resp: httpx.Response = client.get(url(w.project), params=params, headers=headers)
        return resp

    for resp in (
        reuse(token(sub), q="R"),
        reuse(token(sub), status="DRAFT"),
        reuse(token(sub), discipline="STRUCT"),
    ):
        assert resp.json()["code"] == "CURSOR_INVALID"
        assert resp.status_code == 422
    uid2, sub2 = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.project, uid2, "VIEWER")
    assert reuse(token(sub2)).json()["code"] == "CURSOR_INVALID"
    assert reuse(token(sub)).status_code == 200


def test_access_rules_and_isolation(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    add(w, "MINE")
    other = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other, w.user, "VIEWER")
    add(w, "THEIRS", project_id=other)
    assert codes(client.get(url(w.project), headers=token(sub))) == ["MINE"]
    assert codes(client.get(url(other), headers=token(sub))) == ["THEIRS"]

    _, outsider = user(db_engine, w.tenant)
    assert client.get(url(w.project), headers=token(outsider)).status_code == 404
    foreign = World(db_engine)
    foreign.tenant = tenant(db_engine)
    foreign.project = project(db_engine, foreign.tenant)
    assert client.get(url(foreign.project), headers=token(sub)).status_code == 404

    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": w.project}
        )
    assert codes(client.get(url(w.project), headers=token(sub))) == ["MINE"]

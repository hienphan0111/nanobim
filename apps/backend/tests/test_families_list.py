"""listFamilies on real PostgreSQL."""

from __future__ import annotations

import uuid
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.families import build_filters, filter_hash
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user
from tests.test_families_repo import _rev


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "listFamilies", resp)


def setup(engine: Engine) -> tuple[uuid.UUID, str]:
    t = tenant(engine)
    _, sub = user(engine, t)
    return t, sub


def get(client: TestClient, sub: str, **params: Any) -> httpx.Response:
    resp: httpx.Response = client.get("/v2/families", params=params, headers=token(sub))
    return resp


def names(resp: httpx.Response) -> list[str]:
    assert resp.status_code == 200, resp.text
    conforms_body = resp.json()
    assert set(conforms_body) == {"items", "nextCursor"}
    return [i["name"] for i in conforms_body["items"]]


def test_paging_three_pages(client: TestClient, db_engine: Engine) -> None:
    t, sub = setup(db_engine)
    fids = [uuid.uuid4() for _ in range(12)]
    for n, fid in enumerate(fids):
        _rev(db_engine, t, f"Fam {n:02d}" if n % 2 else f"fam {n:02d}", family_id=fid)
    _rev(db_engine, t, "old", is_current=False)
    seen: list[str] = []
    sizes: list[int] = []
    cursor: str | None = None
    while True:
        params: dict[str, Any] = {"limit": 5}
        if cursor:
            params["cursor"] = cursor
        resp = get(client, sub, **params)
        conforms(client, resp)
        assert "ETag" in resp.headers
        body = resp.json()
        assert "snapshotToken" not in body
        sizes.append(len(body["items"]))
        seen += [i["id"] for i in body["items"]]
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert sizes == [5, 5, 2]
    assert sorted(seen) == sorted(str(f) for f in fids)
    with db_engine.begin() as conn:
        order = [
            str(r[0])
            for r in conn.execute(
                text(
                    "SELECT family_id FROM family_revisions WHERE tenant_id = :t AND is_current "
                    "ORDER BY lower(name), family_id"
                ),
                {"t": t},
            )
        ]
    assert seen == order


def test_default_limit_and_item_shape(client: TestClient, db_engine: Engine) -> None:
    t, sub = setup(db_engine)
    tid = uuid.uuid4()
    _rev(db_engine, t, "Door", discipline="ARC", types=((tid, "900"),))
    for n in range(50):
        _rev(db_engine, t, f"Z{n:02d}")
    resp = get(client, sub)
    conforms(client, resp)
    assert len(resp.json()["items"]) == 50
    assert resp.json()["nextCursor"]
    item = get(client, sub, q="door").json()["items"][0]
    assert set(item) == {
        "id",
        "revisionId",
        "catalogId",
        "name",
        "category",
        "types",
        "qaState",
        "revitMajor",
    }
    assert item["types"] == [{"id": str(tid), "name": "900"}]


def test_filters_and_isolation(client: TestClient, db_engine: Engine) -> None:
    t, sub = setup(db_engine)
    cat, ty = uuid.uuid4(), uuid.uuid4()
    _rev(db_engine, t, "Alpha Door", catalog_id=cat, types=((ty, "t"),), discipline="ARC")
    _rev(db_engine, t, "Beta Door", catalog_id=cat, qa_state="PENDING", discipline="STR")
    _rev(db_engine, t, "Gamma", types=((uuid.uuid4(), "t"),))
    other = tenant(db_engine)
    other_ty = uuid.uuid4()
    other_cat = uuid.uuid4()
    _rev(db_engine, other, "Alpha Door", catalog_id=other_cat, types=((other_ty, "t"),))
    assert names(get(client, sub)) == ["Alpha Door", "Beta Door", "Gamma"]
    assert names(get(client, sub, q="DOOR")) == ["Alpha Door", "Beta Door"]
    assert names(get(client, sub, status="PENDING")) == ["Beta Door"]
    assert names(get(client, sub, discipline="STR")) == ["Beta Door"]
    assert names(get(client, sub, catalogId=str(cat))) == ["Alpha Door", "Beta Door"]
    assert names(get(client, sub, typeId=str(ty))) == ["Alpha Door"]
    assert names(get(client, sub, catalogId=str(cat), typeId=str(ty), q="alpha")) == ["Alpha Door"]
    assert names(get(client, sub, catalogId=str(other_cat))) == []
    assert names(get(client, sub, typeId=str(other_ty))) == []


def test_cursor_binding(client: TestClient, db_engine: Engine) -> None:
    t, sub = setup(db_engine)
    for n in range(3):
        _rev(db_engine, t, f"F{n}", discipline="ARC")
    cursor = get(client, sub, limit=1, discipline="ARC").json()["nextCursor"]
    assert cursor
    _, other_sub = user(db_engine, t)
    u = str(uuid.uuid4())
    attempts = [
        get(client, sub, limit=1, discipline="ARC", q="F", cursor=cursor),
        get(client, sub, limit=1, discipline="ARC", q="", cursor=cursor),
        get(client, sub, limit=1, discipline="ARC", status="APPROVED", cursor=cursor),
        get(client, sub, limit=1, discipline="STR", cursor=cursor),
        get(client, sub, limit=1, cursor=cursor),
        get(client, sub, limit=1, discipline="ARC", catalogId=u, cursor=cursor),
        get(client, sub, limit=1, discipline="ARC", typeId=u, cursor=cursor),
        get(client, other_sub, limit=1, discipline="ARC", cursor=cursor),
        get(client, sub, limit=1, discipline="ARC", cursor=cursor + "x"),
    ]
    for resp in attempts:
        assert resp.status_code == 422 and resp.json()["code"] == "CURSOR_INVALID", resp.text
    assert get(client, sub, limit=1, discipline="ARC", cursor=cursor).status_code == 200


@pytest.mark.parametrize(
    ("params", "pointer", "code"),
    [
        ({"limit": "0"}, "/query/limit", "minimum"),
        ({"limit": "101"}, "/query/limit", "maximum"),
        ({"q": "x" * 201}, "/query/q", "maxLength"),
        ({"status": "DRAFT"}, "/query/status", "enum"),
        ({"catalogId": "nope"}, "/query/catalogId", "format"),
        ({"typeId": "nope"}, "/query/typeId", "format"),
    ],
)
def test_bad_query_400(
    client: TestClient, db_engine: Engine, params: dict[str, str], pointer: str, code: str
) -> None:
    _, sub = setup(db_engine)
    resp = get(client, sub, **params)
    conforms(client, resp)
    assert resp.status_code == 400 and resp.json()["code"] == "VALIDATION_FAILED"
    assert resp.json()["fieldErrors"][0]["path"] == pointer
    assert resp.json()["fieldErrors"][0]["code"] == code
    assert names(get(client, sub, q="x" * 200)) == []


def test_auth(client: TestClient, db_engine: Engine) -> None:
    t, _ = setup(db_engine)
    assert client.get("/v2/families").status_code == 401
    _, inactive = user(db_engine, t, active=False)
    assert get(client, inactive).status_code == 401
    unknown = client.get("/v2/families", headers=token("nobody", issuer="https://unknown.example/"))
    assert unknown.status_code == 401


def test_etag_changes_with_revision(client: TestClient, db_engine: Engine) -> None:
    t, sub = setup(db_engine)
    rid = _rev(db_engine, t, "A")
    first = get(client, sub)
    conforms(client, first)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE family_revisions SET revision = revision + 1 WHERE id = :i"), {"i": rid}
        )
    second = get(client, sub)
    assert first.headers["ETag"] != second.headers["ETag"]


def test_long_names_page_via_anchor_cursor(client: TestClient, db_engine: Engine) -> None:
    t, sub = setup(db_engine)
    _rev(db_engine, t, "門" * 121)
    _rev(db_engine, t, "門" * 121)
    first = get(client, sub, limit=1)
    conforms(client, first)
    cursor = first.json()["nextCursor"]
    assert cursor and len(cursor) <= 1024
    second = get(client, sub, limit=1, cursor=cursor)
    conforms(client, second)
    assert names(second) == ["門" * 121]
    assert second.json()["nextCursor"] is None
    assert first.json()["items"][0]["id"] != second.json()["items"][0]["id"]


def _forged_cursor(client: TestClient, db_engine: Engine, sub: str, anchor: str) -> str:
    # Same binding as a real page-1 cursor of this caller, but with an arbitrary anchor.
    real = get(client, sub, limit=1).json()["nextCursor"]
    assert real
    with db_engine.begin() as conn:
        uid, tid = conn.execute(
            text("SELECT id, tenant_id FROM users WHERE oidc_subject = :s"), {"s": sub}
        ).one()
    assert isinstance(client.app, FastAPI)
    binding = CursorBinding(
        "listFamilies",
        str(tid),
        str(uid),
        str(uid),
        filter_hash(build_filters(None, None, None, None, None)),
        None,
    )
    return encode_cursor(client.app.state.settings.cursor_secret, binding, (anchor,))


def test_cursor_anchor_must_be_current_in_tenant(client: TestClient, db_engine: Engine) -> None:
    t, sub = setup(db_engine)
    _rev(db_engine, t, "A")
    _rev(db_engine, t, "B")
    other = tenant(db_engine)
    foreign = uuid.uuid4()
    _rev(db_engine, other, "Z", family_id=foreign)
    stale = uuid.uuid4()
    _rev(db_engine, t, "old", family_id=stale, is_current=False)
    for anchor in (str(foreign), str(uuid.uuid4()), str(stale)):
        resp = get(client, sub, cursor=_forged_cursor(client, db_engine, sub, anchor))
        assert resp.status_code == 422 and resp.json()["code"] == "CURSOR_INVALID", resp.text

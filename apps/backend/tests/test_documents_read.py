"""listDocuments and getDocument on real PostgreSQL."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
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
from tests.test_documents_repo import _doc, _source, _store
from tests.test_sources_repo import World

T0 = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def setup(engine: Engine) -> tuple[World, str]:
    w = World(engine)
    w.tenant = tenant(engine)
    w.user, sub = user(engine, w.tenant)
    w.project = project(engine, w.tenant)
    member(engine, w.tenant, w.project, w.user, "VIEWER")
    return w, sub


def add(
    w: World,
    code: str = "D-1",
    name: str = "Plan",
    created_at: datetime = T0,
    state: str = "READY",
    manifest: dict[str, object] | None = None,
    project_id: uuid.UUID | None = None,
) -> uuid.UUID:
    src = _source(w, project_id, manifest)
    with w.engine.begin() as conn:
        conn.execute(
            text("UPDATE source_revisions SET state = :s WHERE id = :i"),
            {"s": state, "i": src.id},
        )
    doc, rev = _doc(w, src.id, code, created_at, project_id)
    doc = type(doc)(**{**vars(doc), "name": name})
    _store(w, doc, rev)
    return doc.id


def url(pid: uuid.UUID, doc: object = "") -> str:
    return f"/v2/projects/{pid}/documents" + (f"/{doc}" if doc else "")


def codes(resp: httpx.Response) -> list[str]:
    assert resp.status_code == 200, resp.text
    return [i["code"] for i in resp.json()["items"]]


def test_120_documents_page_in_order_without_gaps(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    src = _source(w)
    for n in range(120):
        # every third row shares its created_at with the previous one
        doc, rev = _doc(w, src.id, f"D-{n:03}", T0 + timedelta(seconds=n // 3))
        # one source revision per document keeps the fixtures independent
        src2 = _source(w)
        _store(w, doc, type(rev)(**{**vars(rev), "source_revision_id": src2.id}))
    seen: list[str] = []
    sizes: list[int] = []
    cursor: str | None = None
    while True:
        params = {"limit": "50", **({"cursor": cursor} if cursor else {})}
        resp = client.get(url(w.project), params=params, headers=token(sub))
        conforms(client, "listDocuments", resp)
        body = resp.json()
        sizes.append(len(body["items"]))
        seen += [i["id"] for i in body["items"]]
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert sizes == [50, 50, 20]
    assert len(set(seen)) == 120
    with db_engine.connect() as conn:
        expected: Any = conn.execute(
            text("SELECT id FROM design_documents WHERE project_id = :p ORDER BY created_at, id"),
            {"p": w.project},
        ).scalars()
        assert seen == [str(i) for i in expected]


def test_cursor_is_bound_to_filters_caller_and_project(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    for n in range(3):
        add(w, f"D-{n}", created_at=T0 + timedelta(seconds=n))
    cursor = client.get(url(w.project), params={"limit": "1"}, headers=token(sub)).json()[
        "nextCursor"
    ]
    assert cursor

    def reuse(path: uuid.UUID, headers: dict[str, str], **extra: str) -> httpx.Response:
        params: dict[str, str] = {"limit": "1", "cursor": str(cursor), **extra}
        resp: httpx.Response = client.get(url(path), params=params, headers=headers)
        return resp

    for resp in (
        reuse(w.project, token(sub), q="D"),
        reuse(w.project, token(sub), status="READY"),
    ):
        assert resp.status_code == 422
        assert resp.json()["code"] == "CURSOR_INVALID"
    uid2, sub2 = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.project, uid2, "VIEWER")
    assert reuse(w.project, token(sub2)).json()["code"] == "CURSOR_INVALID"
    other = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other, w.user, "VIEWER")
    assert reuse(other, token(sub)).json()["code"] == "CURSOR_INVALID"
    tampered = client.get(url(w.project), params={"cursor": cursor[:-2] + "AA"}, headers=token(sub))
    assert tampered.status_code == 422
    assert tampered.json()["code"] == "CURSOR_INVALID"
    assert reuse(w.project, token(sub)).status_code == 200


@pytest.mark.parametrize("limit", ["0", "101"])
def test_limit_bounds(client: TestClient, db_engine: Engine, limit: str) -> None:
    w, sub = setup(db_engine)
    resp = client.get(url(w.project), params={"limit": limit}, headers=token(sub))
    assert resp.status_code == 400
    assert resp.json()["fieldErrors"][0]["path"] == "/query/limit"


def test_q_matches_literal_wildcards_case_insensitively(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    add(w, "A-1", "Tang 50%_ mong", T0)
    add(w, "A-2", "Tang 505 mong", T0 + timedelta(seconds=1))
    add(w, "SLAB-9", "Other", T0 + timedelta(seconds=2))

    def get(q: str) -> list[str]:
        return codes(client.get(url(w.project), params={"q": q}, headers=token(sub)))

    assert get("50%_") == ["A-1"]
    assert get("  slab ") == ["SLAB-9"]
    assert get("tang") == ["A-1", "A-2"]


@pytest.mark.parametrize(
    ("params", "path", "code", "message"),
    [
        (
            {"status": "DONE"},
            "/query/status",
            "enum",
            "Giá trị không nằm trong danh sách cho phép.",
        ),
        ({"status": ""}, "/query/status", "enum", "Giá trị không nằm trong danh sách cho phép."),
        (
            {"discipline": "ARCH"},
            "/query/discipline",
            "FILTER_UNSUPPORTED",
            "Bộ lọc này chưa được hỗ trợ.",
        ),
        ({"q": " "}, "/query/q", "minLength", "Giá trị quá ngắn."),
        ({"q": "x" * 201}, "/query/q", "maxLength", "Giá trị quá dài."),
    ],
)
def test_invalid_filters(
    client: TestClient,
    db_engine: Engine,
    params: dict[str, str],
    path: str,
    code: str,
    message: str,
) -> None:
    w, sub = setup(db_engine)
    resp = client.get(url(w.project), params=params, headers=token(sub))
    assert resp.status_code == 400
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert resp.json()["fieldErrors"] == [{"path": path, "code": code, "message": message}]


def test_status_filter_treats_quarantined_as_processing(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    add(w, "Q", state="QUARANTINED", created_at=T0)
    add(w, "P", state="PROCESSING", created_at=T0 + timedelta(seconds=1))
    add(w, "R", state="READY", created_at=T0 + timedelta(seconds=2))
    add(w, "X", state="REJECTED", created_at=T0 + timedelta(seconds=3))

    def get(status: str) -> list[str]:
        return codes(client.get(url(w.project), params={"status": status}, headers=token(sub)))

    assert get("READY") == ["R"]
    assert get("PROCESSING") == ["Q", "P"]
    assert get("REJECTED") == ["X"]
    states = {
        i["code"]: i["state"]
        for i in client.get(url(w.project), headers=token(sub)).json()["items"]
    }
    assert states == {"Q": "PROCESSING", "P": "PROCESSING", "R": "READY", "X": "REJECTED"}


def test_get_document_etag_page_count_and_not_found(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    pdf = add(w, "PDF", manifest={"pages": [{"index": 1}, {"index": 2}, {"index": 3}]})
    bare = add(w, "BARE", created_at=T0 + timedelta(seconds=1))
    resp = client.get(url(w.project, pdf), headers=token(sub))
    assert resp.status_code == 200
    conforms(client, "getDocument", resp)
    body = resp.json()
    assert resp.headers["ETag"] == make_etag("document", str(pdf), 1)
    assert body["pageCount"] == 3
    assert body["currentRevisionId"] and body["sourceRevisionId"]
    assert body["calcRunId"] is None
    no_manifest = client.get(url(w.project, bare), headers=token(sub))
    conforms(client, "getDocument", no_manifest)
    assert "pageCount" not in no_manifest.json()

    other = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other, w.user, "VIEWER")
    assert client.get(url(other, pdf), headers=token(sub)).status_code == 404
    assert client.get(url(w.project, uuid.uuid4()), headers=token(sub)).status_code == 404
    assert client.get(url(w.project, "nope"), headers=token(sub)).status_code == 400
    _, outsider = user(db_engine, w.tenant)
    assert client.get(url(w.project, pdf), headers=token(outsider)).status_code == 404
    assert client.get(url(w.project), headers=token(outsider)).status_code == 404


def test_document_reads_hide_foreign_tenants_and_revoked_membership(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    local = add(w)
    foreign = World(db_engine)
    foreign_id = add(foreign)
    for path in (url(foreign.project), url(foreign.project, foreign_id)):
        resp = client.get(path, headers=token(sub))
        assert resp.status_code == 404
        assert resp.json()["code"] == "NOT_FOUND"
    assert client.get(url(w.project, foreign_id), headers=token(sub)).status_code == 404
    assert codes(client.get(url(w.project), headers=token(sub))) == ["D-1"]
    assert client.get(url(w.project, local), headers=token(sub)).status_code == 200

    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET active = false "
                "WHERE tenant_id = :t AND project_id = :p AND user_id = :u"
            ),
            {"t": w.tenant, "p": w.project, "u": w.user},
        )
    for path in (url(w.project), url(w.project, local)):
        resp = client.get(path, headers=token(sub))
        assert resp.status_code == 404
        assert resp.json()["code"] == "NOT_FOUND"

"""listDocuments and getDocument on real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import replace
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
from tests.test_sources_repo import World, _asset, _intent, _revision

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
    # Flip a character in the middle of the signed body so the tamper is never a no-op.
    mid = len(cursor) // 2
    flipped = "B" if cursor[mid] == "A" else "A"
    tampered = client.get(
        url(w.project),
        params={"cursor": cursor[:mid] + flipped + cursor[mid + 1 :]},
        headers=token(sub),
    )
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


def pages_url(pid: uuid.UUID, rev: object) -> str:
    return f"/v2/projects/{pid}/document-revisions/{rev}/pages"


def revision_of(engine: Engine, doc_id: uuid.UUID) -> uuid.UUID:
    with engine.connect() as conn:
        found: Any = conn.execute(
            text("SELECT current_revision_id FROM design_documents WHERE id = :i"), {"i": doc_id}
        ).scalar_one()
    assert isinstance(found, uuid.UUID)
    return found


def page(n: int) -> dict[str, object]:
    return {"pageIndex": n, "width": 595.0, "height": 842.0, "rotation": 0, "state": "READY"}


def test_get_document_pages_orders_pages_and_sets_etag(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    doc = add(w, manifest={"pages": [page(3), page(1), page(2)]})
    rev = revision_of(db_engine, doc)
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE source_revisions SET revision = 7 "
                "WHERE id = (SELECT source_revision_id FROM document_revisions WHERE id = :i)"
            ),
            {"i": rev},
        )
    resp = client.get(pages_url(w.project, rev), headers=token(sub))
    assert resp.status_code == 200, resp.text
    conforms(client, "getDocumentPages", resp)
    body = resp.json()
    assert body["documentRevisionId"] == str(rev)
    assert [p["pageIndex"] for p in body["pages"]] == [1, 2, 3]
    assert resp.headers["ETag"] == make_etag("document-revision", str(rev), 7)


def test_get_document_pages_for_png_without_manifest_is_empty(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    intent = replace(
        _intent(w.tenant, w.project, w.user), file_name="plan.png", mime_type="image/png"
    )
    asset = _asset(intent, None)
    src = replace(_revision(intent, asset.id), state="READY", detected_type="image/png")
    with SqlUnitOfWork(db_engine) as uow:
        uow.sources.insert_asset_with_revision(asset, src)
    doc, rev = _doc(w, src.id, kind="DRAWING")
    _store(w, doc, rev)
    resp = client.get(pages_url(w.project, rev.id), headers=token(sub))
    assert resp.status_code == 200, resp.text
    conforms(client, "getDocumentPages", resp)
    assert resp.json() == {"documentRevisionId": str(rev.id), "pages": []}


def test_older_revision_keeps_its_own_manifest(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    doc = add(w, manifest={"pages": [page(1)]})
    old = revision_of(db_engine, doc)
    newer_src = _source(w, manifest={"pages": [page(1), page(2)]})
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE source_revisions SET state = 'READY' WHERE id = :i"), {"i": newer_src.id}
        )
        old_row = conn.execute(
            text("SELECT * FROM document_revisions WHERE id = :i"), {"i": old}
        ).one()
        new_id = uuid.uuid4()
        conn.execute(
            text(
                "INSERT INTO document_revisions (id, tenant_id, project_id, document_id, "
                "source_revision_id, revision_label, created_at) VALUES (:id, :t, :p, :d, :s, "
                "'B', :c)"
            ),
            {
                "id": new_id,
                "t": old_row.tenant_id,
                "p": old_row.project_id,
                "d": old_row.document_id,
                "s": newer_src.id,
                "c": T0 + timedelta(seconds=1),
            },
        )
        conn.execute(
            text(
                "UPDATE design_documents SET current_revision_id = :r, revision = revision + 1 "
                "WHERE id = :d"
            ),
            {"r": new_id, "d": doc},
        )
    current_resp = client.get(url(w.project, doc), headers=token(sub))
    assert current_resp.status_code == 200, current_resp.text
    assert current_resp.json()["currentRevisionId"] == str(new_id)
    old_resp = client.get(pages_url(w.project, old), headers=token(sub))
    new_resp = client.get(pages_url(w.project, new_id), headers=token(sub))
    for resp in (old_resp, new_resp):
        assert resp.status_code == 200, resp.text
        conforms(client, "getDocumentPages", resp)
    assert old_resp.json() == {"documentRevisionId": str(old), "pages": [page(1)]}
    assert new_resp.json() == {"documentRevisionId": str(new_id), "pages": [page(1), page(2)]}


def test_get_document_pages_hides_other_scopes_and_bad_ids(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    rev = revision_of(db_engine, add(w))
    other = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other, w.user, "VIEWER")
    foreign = World(db_engine)
    foreign_rev = revision_of(db_engine, add(foreign))
    assert client.get(pages_url(other, rev), headers=token(sub)).status_code == 404
    assert client.get(pages_url(w.project, foreign_rev), headers=token(sub)).status_code == 404
    assert client.get(pages_url(w.project, uuid.uuid4()), headers=token(sub)).status_code == 404
    _, outsider = user(db_engine, w.tenant)
    assert client.get(pages_url(w.project, rev), headers=token(outsider)).status_code == 404
    bad = client.get(pages_url(w.project, "nope"), headers=token(sub))
    assert bad.status_code == 400
    assert bad.json()["code"] == "VALIDATION_FAILED"
    assert bad.json()["fieldErrors"][0]["path"] == "/path/revisionId"


def test_source_revision_id_is_not_a_document_revision(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    doc = add(w)
    with db_engine.connect() as conn:
        src: Any = conn.execute(
            text("SELECT r.source_revision_id FROM document_revisions r WHERE r.document_id = :d"),
            {"d": doc},
        ).scalar_one()
    assert client.get(pages_url(w.project, src), headers=token(sub)).status_code == 404


def test_get_document_pages_of_rejected_source_is_409(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    rev = revision_of(db_engine, add(w, state="REJECTED"))
    resp = client.get(pages_url(w.project, rev), headers=token(sub))
    assert resp.status_code == 409
    assert resp.json()["code"] == "SOURCE_NOT_READY"
    assert resp.json()["details"] == {"state": "REJECTED"}

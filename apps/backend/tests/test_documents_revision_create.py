"""createDocumentRevision on real PostgreSQL."""

from __future__ import annotations

import socket
import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.documents import create_document_revision
from nanobim_backend.app.errors import AppError
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token, user
from tests.test_documents_create import PDF, error_path, setup
from tests.test_documents_create import body as create_body
from tests.test_documents_create import post as create_post
from tests.test_sources_repo import SHA, World, _asset, _intent, _revision


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "createDocumentRevision", resp)


def asset(
    w: World,
    project_id: uuid.UUID | None = None,
    state: str = "READY",
    detected: str | None = PDF,
    with_upload: bool = False,
) -> tuple[uuid.UUID, uuid.UUID | None]:
    """A one-revision asset; returns its id and its upload id."""
    intent = _intent(w.tenant, project_id or w.project, w.user)
    with SqlUnitOfWork(w.engine) as uow:
        uow.sources.insert_intent(intent)
        a = _asset(intent, intent.id if with_upload else None)
        uow.sources.insert_asset_with_revision(a, _revision(intent, a.id))
    with w.engine.begin() as conn:
        conn.execute(
            text("UPDATE source_revisions SET state = :s, detected_type = :d WHERE asset_id = :a"),
            {"s": state, "d": detected, "a": a.id},
        )
    return a.id, intent.id if with_upload else None


class Doc:
    def __init__(self, client: TestClient, engine: Engine, role: str = "ENGINEER") -> None:
        self.client, self.engine = client, engine
        self.w, self.sub = setup(engine, role="ENGINEER")
        src = _source_ready(self.w)
        created = create_post(client, self.w.project, self.sub, create_body(self.w, src))
        assert created.status_code == 201, created.text
        self.id: str = created.json()["id"]
        self.etag: str = created.headers["ETag"]
        if role != "ENGINEER":
            self.viewer, self.viewer_sub = user(engine, self.w.tenant)
            member(engine, self.w.tenant, self.w.project, self.viewer, role)

    def body(self, asset_id: uuid.UUID, **extra: Any) -> dict[str, Any]:
        return {
            "documentId": self.id,
            "assetId": str(asset_id),
            "revisionLabel": "B",
            "ownerId": str(self.w.user),
            **extra,
        }

    def post(
        self,
        payload: Any,
        sub: str | None = None,
        etag: str | None = None,
        key: str | None = None,
        project_id: uuid.UUID | None = None,
    ) -> httpx.Response:
        headers = {
            **token(sub or self.sub),
            "Idempotency-Key": key or str(uuid.uuid4()),
            "If-Match": etag or self.etag,
        }
        resp: httpx.Response = self.client.post(
            f"/v2/projects/{project_id or self.w.project}/document-revisions",
            json=payload,
            headers=headers,
        )
        return resp

    def counts(self) -> tuple[int, int]:
        with self.engine.begin() as conn:
            revs: Any = conn.execute(text("SELECT count(*) FROM document_revisions")).scalar_one()
            audits: Any = conn.execute(
                text(
                    "SELECT count(*) FROM audit_records WHERE action = 'document.revision_created'"
                )
            ).scalar_one()
        return int(revs), int(audits)


def _source_ready(w: World) -> uuid.UUID:
    from tests.test_documents_create import source

    src = source(w, pages=0)
    with w.engine.begin() as conn:
        conn.execute(
            text("UPDATE source_revisions SET page_manifest = CAST(:m AS jsonb) WHERE id = :i"),
            {"m": '{"pages": [{"pageIndex": 0}]}', "i": src},
        )
    return src


def test_appends_a_revision(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine)
    aid, _ = asset(d.w)
    resp = d.post(d.body(aid))
    conforms(client, resp)
    assert resp.status_code == 201, resp.text
    new = resp.json()
    assert (new["assetId"], new["revisionLabel"], new["state"]) == (str(aid), "B", "READY")
    assert resp.headers["ETag"] == make_etag("document", d.id, 2)
    got = client.get(f"/v2/projects/{d.w.project}/documents/{d.id}", headers=token(d.sub))
    assert got.json()["currentRevisionId"] == new["id"]
    assert got.json()["revision"] == 2
    assert got.headers["ETag"] == resp.headers["ETag"]
    assert d.counts() == (2, 1)
    with db_engine.begin() as conn:
        old_rev: Any = conn.execute(
            text("SELECT id FROM document_revisions WHERE id <> :n AND document_id = :d"),
            {"n": new["id"], "d": d.id},
        ).scalar_one()
    pages = client.get(
        f"/v2/projects/{d.w.project}/document-revisions/{old_rev}/pages", headers=token(d.sub)
    )
    assert pages.status_code == 200
    chained = d.post(d.body(aid, revisionLabel="C"), etag=resp.headers["ETag"])
    assert chained.status_code == 201, chained.text


def test_missing_if_match_and_key(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine)
    aid, _ = asset(d.w)
    url = f"/v2/projects/{d.w.project}/document-revisions"
    no_match = client.post(
        url, json=d.body(aid), headers={**token(d.sub), "Idempotency-Key": str(uuid.uuid4())}
    )
    assert no_match.status_code == 428
    assert no_match.json()["code"] == "PRECONDITION_REQUIRED"
    no_key = client.post(url, json=d.body(aid), headers={**token(d.sub), "If-Match": d.etag})
    reference = create_post(client, d.w.project, d.sub, {}, key="not-a-uuid")
    assert no_key.status_code in (400, 428)
    assert (
        no_key.status_code
        == client.post(
            f"/v2/projects/{d.w.project}/documents", json={}, headers=token(d.sub)
        ).status_code
    )
    assert reference.status_code == 400
    assert d.counts() == (1, 0)


def test_stale_if_match(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine)
    aid, _ = asset(d.w)
    assert d.post(d.body(aid)).status_code == 201
    resp = d.post(d.body(aid, revisionLabel="C"), etag=d.etag)
    conforms(client, resp)
    assert resp.status_code == 409
    assert resp.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert resp.json()["details"] == {"currentRevision": 2}
    assert d.counts() == (2, 1)


def test_label_conflict_and_other_document(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine)
    aid, _ = asset(d.w)
    first = d.post(d.body(aid))
    assert first.status_code == 201
    dup = d.post(d.body(aid), etag=first.headers["ETag"])
    conforms(client, dup)
    assert dup.status_code == 409
    assert dup.json()["code"] == "DOCUMENT_REVISION_LABEL_CONFLICT"
    assert d.counts() == (2, 1)
    got = client.get(f"/v2/projects/{d.w.project}/documents/{d.id}", headers=token(d.sub))
    assert got.json()["revision"] == 2
    other = create_post(
        client, d.w.project, d.sub, create_body(d.w, _source_ready(d.w), code="D-2")
    ).json()
    ok = d.post(
        {**d.body(aid), "documentId": other["id"]}, etag=make_etag("document", other["id"], 1)
    )
    assert ok.status_code == 201, ok.text


def test_source_checks(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine)
    other_project = project(db_engine, d.w.tenant)
    foreign, _ = asset(d.w, project_id=other_project)
    for missing in (uuid.uuid4(), foreign):
        resp = d.post(d.body(missing))
        conforms(client, resp)
        assert resp.status_code == 422
        assert resp.json()["code"] == "SOURCE_NOT_FOUND"
        assert error_path(resp) == "/assetId"
    foreign_tenant = World(db_engine)
    other_asset, _ = asset(foreign_tenant)
    assert d.post(d.body(other_asset)).status_code == 422
    busy, _ = asset(d.w, state="PROCESSING")
    resp = d.post(d.body(busy))
    conforms(client, resp)
    assert (resp.status_code, resp.json()["code"]) == (409, "SOURCE_NOT_READY")
    assert resp.json()["details"] == {"state": "PROCESSING"}
    good, upload = asset(d.w, with_upload=True)
    wrong_sha = d.post(d.body(good, sha256="0" * 64))
    assert wrong_sha.status_code == 422 and error_path(wrong_sha) == "/sha256"
    wrong_upload = d.post(d.body(good, uploadId=str(uuid.uuid4())))
    assert wrong_upload.status_code == 422 and error_path(wrong_upload) == "/uploadId"
    no_upload, _ = asset(d.w)
    assert error_path(d.post(d.body(no_upload, uploadId=str(upload)))) == "/uploadId"
    matching = d.post(d.body(good, sha256=SHA, uploadId=str(upload)))
    assert matching.status_code == 201, matching.text
    assert d.counts() == (2, 1)


def test_pdf_document_needs_pdf_head(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine)
    png, _ = asset(d.w, detected="image/png")
    resp = d.post(d.body(png))
    assert resp.status_code == 422
    assert resp.json()["code"] == "KIND_SOURCE_MISMATCH"
    assert error_path(resp) == "/assetId"


def test_owner_must_be_eligible(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine)
    aid, _ = asset(d.w)
    resp = d.post(d.body(aid, ownerId=str(uuid.uuid4())))
    assert resp.status_code == 422
    assert resp.json()["code"] == "OWNER_NOT_ELIGIBLE"
    assert error_path(resp) == "/ownerId"
    assert d.counts() == (1, 0)


def test_external_url_https_only_and_never_fetched(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    d = Doc(client, db_engine)
    aid, _ = asset(d.w)
    for bad in ("http://example.com/a", "file:///etc/passwd", "https:///nohost"):
        resp = d.post(d.body(aid, externalUrl=bad))
        assert resp.status_code == 422, bad
        assert error_path(resp) == "/externalUrl"

    def no_resolve(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError(f"outbound lookup {args}")

    monkeypatch.setattr(socket, "getaddrinfo", no_resolve)
    resp = d.post(d.body(aid, externalUrl="https://plans.invalid/a.pdf"))
    assert resp.status_code == 201, resp.text
    with db_engine.begin() as conn:
        url: Any = conn.execute(
            text("SELECT external_url FROM document_revisions WHERE id = :i"),
            {"i": resp.json()["id"]},
        ).scalar_one()
    assert url == "https://plans.invalid/a.pdf"


def test_authorization(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine, role="VIEWER")
    aid, _ = asset(d.w)
    assert d.post(d.body(aid), sub=d.viewer_sub).status_code == 403
    _, stranger = user(db_engine, d.w.tenant)
    assert d.post(d.body(aid), sub=stranger).status_code == 404
    elsewhere = project(db_engine, d.w.tenant)
    member(db_engine, d.w.tenant, elsewhere, d.w.user, "ENGINEER")
    resp = d.post(d.body(aid), project_id=elsewhere)
    conforms(client, resp)
    assert resp.status_code == 404
    assert d.counts() == (1, 0)


def test_idempotent_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine)
    aid, _ = asset(d.w)
    key = str(uuid.uuid4())
    first = d.post(d.body(aid), key=key)
    again = d.post(d.body(aid), key=key)
    assert (first.status_code, again.status_code) == (201, 201)
    assert again.json() == first.json()
    assert again.headers["ETag"] == first.headers["ETag"]
    assert d.counts() == (2, 1)
    other = d.post(d.body(aid, revisionLabel="Z"), key=key)
    assert other.status_code == 409
    assert other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def _blocked_count(engine: Engine) -> int:
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        n: Any = conn.execute(
            text(
                "SELECT count(*) FROM pg_stat_activity "
                "WHERE cardinality(pg_blocking_pids(pid)) > 0 AND pid <> pg_backend_pid()"
            )
        ).scalar_one()
    return int(n)


def run_behind_document_lock(
    d: Doc, attempts: list[Callable[[], httpx.Response]], hold: str | None = None
) -> list[httpx.Response]:
    """Start every attempt while a transaction holds the document row lock; release once all
    of them are blocked (pg_blocking_pids, with a deadline), optionally running ``hold`` first."""
    with db_conn(d.engine) as holder:
        holder.execute(text("SELECT 1 FROM design_documents WHERE id = :i FOR UPDATE"), {"i": d.id})
        with ThreadPoolExecutor(len(attempts)) as pool:
            futures = [pool.submit(a) for a in attempts]
            deadline = time.monotonic() + 15
            while _blocked_count(d.engine) < len(attempts):
                assert time.monotonic() < deadline, "requests never blocked on the document lock"
            if hold is not None:
                holder.execute(text(hold), {"u": d.w.user})
            holder.commit()
            return [f.result(timeout=30) for f in futures]


def db_conn(engine: Engine) -> Any:
    return engine.connect()


def test_same_if_match_yields_one_winner(client: TestClient, db_engine: Engine) -> None:
    d = Doc(client, db_engine)
    a1, _ = asset(d.w)
    a2, _ = asset(d.w)
    results = run_behind_document_lock(
        d,
        [
            lambda: d.post(d.body(a1, revisionLabel="X")),
            lambda: d.post(d.body(a2, revisionLabel="Y")),
        ],
    )
    assert sorted(r.status_code for r in results) == [201, 409]
    loser = next(r for r in results if r.status_code == 409)
    assert loser.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert loser.json()["details"] == {"currentRevision": 2}
    assert d.counts() == (2, 1)


def test_same_label_on_different_bases_yields_one_winner(
    client: TestClient, db_engine: Engine
) -> None:
    d = Doc(client, db_engine)
    a1, _ = asset(d.w)
    first = d.post(d.body(a1, revisionLabel="A"))
    assert first.status_code == 201
    results = run_behind_document_lock(
        d,
        [
            lambda: d.post(d.body(a1, revisionLabel="L"), etag=first.headers["ETag"]),
            lambda: d.post(d.body(a1, revisionLabel="L"), etag=d.etag),
        ],
    )
    assert sorted(r.status_code for r in results) == [201, 409]
    with db_engine.begin() as conn:
        n: Any = conn.execute(
            text("SELECT count(*) FROM document_revisions WHERE revision_label = 'L'")
        ).scalar_one()
    assert n == 1
    assert d.counts() == (3, 2)


def test_revoked_membership_is_rechecked_under_the_lock(
    client: TestClient, db_engine: Engine
) -> None:
    d = Doc(client, db_engine)
    a1, _ = asset(d.w)
    (resp,) = run_behind_document_lock(
        d,
        [lambda: d.post(d.body(a1))],
        hold="UPDATE project_memberships SET active = false WHERE user_id = :u",
    )
    assert resp.status_code in (403, 404)
    assert d.counts() == (1, 0)


def test_use_case_rechecks_revoked_membership(db_engine: Engine) -> None:
    w, _ = setup(db_engine)
    scope = ProjectScope(w.tenant, w.project, w.user, frozenset({"member.write"}))
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET active = false WHERE user_id = :u"), {"u": w.user}
        )
    payload = {
        "documentId": str(uuid.uuid4()),
        "assetId": str(uuid.uuid4()),
        "revisionLabel": "B",
        "ownerId": str(w.user),
    }
    with pytest.raises(AppError) as err, SqlUnitOfWork(db_engine) as uow:
        create_document_revision(uow, scope, payload, '"x"', uuid.uuid4())
    assert err.value.status == 404

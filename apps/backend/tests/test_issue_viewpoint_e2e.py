"""Evidence upload -> viewpoint while quarantined -> MODEL issue -> scan -> download, end to end."""

from __future__ import annotations

import hashlib
import logging
import uuid
from collections.abc import Iterator
from urllib.parse import unquote, urlsplit

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import PresignedRequestRejected
from tests.contract_harness import assert_route_matches_contract
from tests.leak_scan import log_text
from tests.pdf_fixtures import pdf_bytes, three_pages
from tests.test_authorization import ISSUER, NOW, Keys, member, token, user
from tests.test_issues_create import body as issue_body
from tests.test_source_scan import PNG, SpyStore, runner
from tests.test_uploads_create import body as intent_body
from tests.test_uploads_finalize import BoundedUnitOfWork, finalize
from tests.test_viewpoints_create import World, count


@pytest.fixture(autouse=True)
def _no_presigned_urls_in_logs(caplog: pytest.LogCaptureFixture) -> Iterator[None]:
    caplog.set_level(logging.DEBUG)
    yield
    for when in ("setup", "call", "teardown"):
        assert "memory://" not in log_text(caplog.get_records(when))


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


@pytest.fixture
def store() -> SpyStore:
    return SpyStore()


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine, store: SpyStore) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(
        settings,
        signing_keys=Keys(),
        uow_factory=lambda: BoundedUnitOfWork(db_engine),
        object_store=store,
    )
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


class Flow:
    """A reviewer in a project with a bound model, driving the public API."""

    def __init__(self, client: TestClient, engine: Engine) -> None:
        self.client, self.engine = client, engine
        self.w = World(engine, role="REVIEWER")
        self.pid, self.sub = self.w.pid, self.w.sub
        self.binding = self.w.binding()
        self.posted_target: dict[str, object] = {}
        self.assignee, _ = user(engine, self.w.tenant)
        member(engine, self.w.tenant, self.pid, self.assignee, "ENGINEER")

    def headers(self) -> dict[str, str]:
        return {**token(self.sub), "Idempotency-Key": str(uuid.uuid4())}

    def upload(self, data: bytes, name: str = "viewpoint.png") -> tuple[uuid.UUID, str]:
        """createUploadIntent, PUT, finalizeUpload; returns (revision id, sha256)."""
        digest = hashlib.sha256(data).hexdigest()
        payload = intent_body(
            fileName=name,
            mimeType="image/png",
            sizeBytes=len(data),
            sha256=digest,
            purpose="ISSUE_EVIDENCE",
        )
        resp = self.client.post(
            f"/v2/projects/{self.pid}/uploads", json=payload, headers=self.headers()
        )
        assert resp.status_code == 201, resp.text
        conforms(self.client, "createUploadIntent", resp)
        grant = resp.json()
        assert isinstance(self.client.app, FastAPI)
        self.client.app.state.object_store.simulate_presigned_put(
            grant["uploadUrl"], data, grant["requiredHeaders"]
        )
        done = finalize(
            self.client,
            self.pid,
            self.sub,
            uuid.UUID(grant["uploadId"]),
            {"sha256": digest, "sizeBytes": len(data)},
        )
        assert done.status_code == 202, done.text
        conforms(self.client, "finalizeUpload", done)
        assert done.json()["state"] == "QUARANTINED"
        assert done.json()["sha256"] == digest
        return uuid.UUID(done.json()["sourceRevisionId"]), digest

    def viewpoint(self, rid: uuid.UUID, sha: str) -> httpx.Response:
        payload = self.w.body(rid, self.binding, imageSha256=sha)
        self.posted_target = payload["target"]
        resp: httpx.Response = self.client.post(
            f"/v2/projects/{self.pid}/viewpoints", json=payload, headers=self.headers()
        )
        return resp

    def download(self, rid: uuid.UUID) -> httpx.Response:
        resp: httpx.Response = self.client.get(
            f"/v2/projects/{self.pid}/source-revisions/{rid}/download", headers=token(self.sub)
        )
        return resp

    def issue_count(self) -> int:
        return count(self.engine, "SELECT count(*) FROM issues WHERE project_id = :p", p=self.pid)

    def viewpoint_count(self) -> int:
        return count(
            self.engine, "SELECT count(*) FROM viewpoints WHERE project_id = :p", p=self.pid
        )


def test_upload_to_model_issue_to_download(
    client: TestClient,
    db_engine: Engine,
    settings: Settings,
    store: SpyStore,
) -> None:
    f = Flow(client, db_engine)
    rid, sha = f.upload(PNG)
    assert (
        count(
            db_engine,
            "SELECT count(*) FROM source_revisions WHERE id = :i AND state = 'QUARANTINED'",
            i=rid,
        )
        == 1
    )

    created = f.viewpoint(rid, sha)
    assert created.status_code == 201, created.text
    conforms(client, "createViewpoint", created)
    posted_target = f.posted_target
    vp = created.json()
    assert vp["imageRevisionId"] == str(rid) and vp["target"] == posted_target

    early = f.download(rid)
    assert early.status_code == 409 and early.json()["code"] == "SOURCE_NOT_READY"
    conforms(client, "getSourceDownload", early)

    source = {"kind": "MODEL", "bindingId": str(f.binding)}
    payload = issue_body(f.assignee, source=source, viewpointId=vp["id"])
    made = client.post(f"/v2/projects/{f.pid}/issues", json=payload, headers=f.headers())
    assert made.status_code == 201, made.text
    conforms(client, "createIssue", made)
    issue = made.json()
    assert issue["viewpointId"] == vp["id"] and issue["source"] == source

    run, registry = runner(db_engine, settings, store)
    assert run.run_once(registry)
    state = count(
        db_engine, "SELECT count(*) FROM source_revisions WHERE id = :i AND state = 'READY'", i=rid
    )
    assert state == 1

    grant = f.download(rid)
    assert grant.status_code == 200, grant.text
    conforms(client, "getSourceDownload", grant)
    assert grant.json()["sha256"] == sha
    key = unquote(urlsplit(grant.json()["downloadUrl"]).path.removeprefix("/"))
    assert store.get(key) == PNG

    got = client.get(f"/v2/projects/{f.pid}/issues/{issue['id']}", headers=token(f.sub))
    assert got.status_code == 200
    conforms(client, "getIssue", got)
    assert got.json()["viewpointId"] == vp["id"]
    listed = client.get(f"/v2/projects/{f.pid}/issues", headers=token(f.sub))
    assert listed.status_code == 200
    conforms(client, "listIssues", listed)
    assert [i["viewpointId"] for i in listed.json()["items"]] == [vp["id"]]
    fetched = client.get(f"/v2/projects/{f.pid}/viewpoints/{vp['id']}", headers=token(f.sub))
    assert fetched.status_code == 200
    conforms(client, "getViewpoint", fetched)
    assert fetched.json()["target"] == posted_target


def test_tampered_bytes_never_reach_the_store(client: TestClient, db_engine: Engine) -> None:
    f = Flow(client, db_engine)
    data = PNG
    payload = intent_body(
        fileName="v.png",
        mimeType="image/png",
        sizeBytes=len(data),
        sha256=hashlib.sha256(data).hexdigest(),
        purpose="ISSUE_EVIDENCE",
    )
    resp = client.post(f"/v2/projects/{f.pid}/uploads", json=payload, headers=f.headers())
    assert resp.status_code == 201, resp.text
    conforms(client, "createUploadIntent", resp)
    grant = resp.json()
    assert isinstance(client.app, FastAPI)
    with pytest.raises(PresignedRequestRejected):
        client.app.state.object_store.simulate_presigned_put(
            grant["uploadUrl"], PNG + b"x", grant["requiredHeaders"]
        )
    done = finalize(
        client,
        f.pid,
        f.sub,
        uuid.UUID(grant["uploadId"]),
        {"sha256": hashlib.sha256(data).hexdigest(), "sizeBytes": len(data)},
    )
    assert done.status_code == 409, done.text
    conforms(client, "finalizeUpload", done)
    assert done.json()["code"] == "UPLOAD_OBJECT_MISSING"
    assert f.viewpoint_count() == 0 and f.issue_count() == 0


def test_viewpoint_with_other_hash_is_refused(client: TestClient, db_engine: Engine) -> None:
    f = Flow(client, db_engine)
    rid, _ = f.upload(PNG)
    wrong = hashlib.sha256(PNG + b"x").hexdigest()
    resp = f.viewpoint(rid, wrong)
    assert resp.status_code == 422, resp.text
    conforms(client, "createViewpoint", resp)
    assert resp.json()["code"] == "VIEWPOINT_IMAGE_INVALID"
    assert f.viewpoint_count() == 0 and f.issue_count() == 0


def test_pdf_renamed_png_is_rejected_then_refused(
    client: TestClient, db_engine: Engine, settings: Settings, store: SpyStore
) -> None:
    f = Flow(client, db_engine)
    pdf = pdf_bytes(three_pages())
    rid, sha = f.upload(pdf, "fake.png")
    run, registry = runner(db_engine, settings, store)
    assert run.run_once(registry)
    row = count(
        db_engine,
        "SELECT count(*) FROM source_revisions WHERE id = :i AND state = 'REJECTED' "
        "AND reject_reason = 'CONTENT_TYPE_MISMATCH'",
        i=rid,
    )
    assert row == 1
    resp = f.viewpoint(rid, sha)
    assert resp.status_code == 422, resp.text
    conforms(client, "createViewpoint", resp)
    assert resp.json()["code"] == "VIEWPOINT_IMAGE_INVALID"
    assert f.viewpoint_count() == 0 and f.issue_count() == 0
    download = f.download(rid)
    assert download.status_code == 409, download.text
    conforms(client, "getSourceDownload", download)
    assert download.json()["code"] == "SOURCE_NOT_READY"

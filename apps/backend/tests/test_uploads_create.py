"""createUploadIntent on real PostgreSQL with the in-memory object store."""

from __future__ import annotations

import base64
import hashlib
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
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.uploads import create_upload_intent
from nanobim_backend.domain.capabilities import MEMBER_WRITE
from nanobim_backend.domain.uploads import object_key_for
from nanobim_backend.infra.config import ConfigError, Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.object_store_s3 import S3ObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user

PDF = b"%PDF-1.7 content"
DIGEST = hashlib.sha256(PDF).hexdigest()
MAX = 209715200


@pytest.fixture
def store() -> InMemoryObjectStore:
    return InMemoryObjectStore(clock=lambda: NOW)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine, store: InMemoryObjectStore) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(
        settings,
        signing_keys=Keys(),
        uow_factory=lambda: SqlUnitOfWork(db_engine),
        object_store=store,
    )
    app.state.clock = lambda: NOW
    return TestClient(app)


def setup(engine: Engine, role: str = "ENGINEER") -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    return t, pid, uid, sub


def body(**extra: Any) -> dict[str, Any]:
    return {
        "fileName": "Secret plan.pdf",
        "mimeType": "application/pdf",
        "sizeBytes": len(PDF),
        "sha256": DIGEST,
        "purpose": "DESIGN_DOCUMENT",
        **extra,
    }


def post(
    client: TestClient, pid: uuid.UUID, sub: str, payload: Any, key: str | None = None
) -> httpx.Response:
    headers = token(sub)
    if key != "":
        headers["Idempotency-Key"] = key or str(uuid.uuid4())
    resp: httpx.Response = client.post(f"/v2/projects/{pid}/uploads", json=payload, headers=headers)
    return resp


def count(engine: Engine, sql: str, **params: Any) -> int:
    with engine.begin() as conn:
        return int(conn.execute(text(sql), params).scalar_one())


def rows(engine: Engine, pid: uuid.UUID) -> tuple[int, int]:
    p = {"p": pid}
    return (
        count(engine, "SELECT count(*) FROM upload_intents WHERE project_id = :p", **p),
        count(engine, "SELECT count(*) FROM audit_records WHERE project_id = :p", **p),
    )


def test_valid_pdf_intent_returns_a_conforming_grant_the_store_accepts(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore
) -> None:
    t, pid, uid, sub = setup(db_engine)
    resp = post(client, pid, sub, body())
    assert resp.status_code == 201, resp.text
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "createUploadIntent", resp)
    grant = resp.json()
    assert grant["method"] == "PUT" and grant["maxSizeBytes"] == MAX
    assert grant["expiresAt"] == (NOW + timedelta(minutes=15)).isoformat().replace(
        "+00:00", "Z"
    ).replace("Z", ".000000Z")
    headers = grant["requiredHeaders"]
    assert headers == {
        "Content-Type": "application/pdf",
        "x-amz-checksum-sha256": base64.b64encode(bytes.fromhex(DIGEST)).decode(),
    }
    store.simulate_presigned_put(grant["uploadUrl"], PDF, headers)
    key = object_key_for(t, pid, uuid.UUID(grant["uploadId"]))
    assert key == f"t/{t}/p/{pid}/u/{grant['uploadId']}"
    assert store.get(key) == PDF
    with db_engine.begin() as conn:
        intent = conn.execute(
            text("SELECT state, object_key, file_name, created_by FROM upload_intents")
        ).one()
    assert (intent.state, intent.object_key, intent.created_by) == ("PENDING", key, uid)
    assert intent.file_name == "Secret plan.pdf"


@pytest.mark.parametrize(
    ("payload", "status", "code", "path"),
    [
        (body(sizeBytes=MAX + 1), 422, "UPLOAD_TOO_LARGE", "/sizeBytes"),
        (body(fileName="a.exe"), 422, "UPLOAD_TYPE_NOT_ALLOWED", "/fileName"),
        (body(mimeType="image/png"), 422, "UPLOAD_TYPE_NOT_ALLOWED", "/mimeType"),
        (body(mimeType="application/zip"), 422, "UPLOAD_TYPE_NOT_ALLOWED", "/mimeType"),
        (body(fileName="a.png", mimeType="image/png"), 422, "UPLOAD_TYPE_NOT_ALLOWED", "/fileName"),
        (body(purpose="CAD"), 422, "UPLOAD_PURPOSE_UNSUPPORTED", "/purpose"),
        (body(extra=1), 400, "VALIDATION_FAILED", None),
    ],
)
def test_rejected_bodies_write_nothing(
    client: TestClient,
    db_engine: Engine,
    payload: dict[str, Any],
    status: int,
    code: str,
    path: str | None,
) -> None:
    _, pid, _, sub = setup(db_engine)
    resp = post(client, pid, sub, payload)
    assert resp.status_code == status and resp.json()["code"] == code
    if path is not None:
        assert resp.json()["fieldErrors"][0]["path"] == path
    assert rows(db_engine, pid) == (0, 0)


def test_project_reference_allows_images(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    for name, mime in (("a.PNG", "image/png"), ("a.jpg", "image/jpeg"), ("a.jpeg", "image/jpeg")):
        resp = post(
            client, pid, sub, body(purpose="PROJECT_REFERENCE", fileName=name, mimeType=mime)
        )
        assert resp.status_code == 201, resp.text
    assert post(client, pid, sub, body(fileName="a.png", mimeType="image/png")).status_code == 422


def test_authorization_statuses(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = setup(db_engine)
    viewer, vsub = user(db_engine, t)
    member(db_engine, t, pid, viewer, "VIEWER")
    _, stranger = user(db_engine, t)
    assert post(client, pid, vsub, body()).status_code == 403
    assert post(client, pid, stranger, body()).status_code == 404
    assert post(client, pid, sub, body(), key="").status_code == 400
    assert rows(db_engine, pid) == (0, 0)


def test_replay_returns_identical_body_and_conflict_on_other_body(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, _, sub = setup(db_engine)
    key = str(uuid.uuid4())
    first = post(client, pid, sub, body(), key)
    again = post(client, pid, sub, body(), key)
    assert again.status_code == 201 and again.json() == first.json()
    assert rows(db_engine, pid)[0] == 1
    other = post(client, pid, sub, body(sizeBytes=5), key)
    assert other.status_code == 409 and other.json()["code"] == "IDEMPOTENCY_CONFLICT"


@pytest.mark.parametrize("store_kind", ["memory", "s3"])
def test_audit_row_and_logs_do_not_leak_file_name_or_url(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture, store_kind: str
) -> None:
    _, pid, _, sub = setup(db_engine)
    assert isinstance(client.app, FastAPI)
    if store_kind == "s3":
        # Presigning is local: exercise the production signer without an S3 server.
        client.app.state.object_store = S3ObjectStore.from_settings(
            replace(
                client.app.state.settings,
                object_store_access_key="synthetic-access",
                object_store_secret_key="synthetic-secret",
            )
        )
    with caplog.at_level(logging.DEBUG):
        resp = post(client, pid, sub, body())
    assert resp.status_code == 201, resp.text
    grant = resp.json()
    with db_engine.begin() as conn:
        audit = conn.execute(
            text("SELECT * FROM audit_records WHERE action = 'upload.intent.created'")
        ).all()
    assert len(audit) == 1 and str(audit[0].entity_id) == grant["uploadId"]
    query = urlsplit(grant["uploadUrl"]).query
    signature = parse_qs(query)["X-Amz-Signature"][0] if store_kind == "s3" else query
    dump = repr(audit) + caplog.text
    assert "Secret plan" not in dump and grant["uploadUrl"] not in dump and signature not in dump


def test_membership_is_rechecked_under_the_lock(
    db_engine: Engine, store: InMemoryObjectStore
) -> None:
    t, pid, uid, _ = setup(db_engine)
    scope = ProjectScope(t, pid, uid, frozenset({MEMBER_WRITE}))
    caller = {"p": pid, "u": uid}

    def attempt() -> AppError:
        with pytest.raises(AppError) as info, SqlUnitOfWork(db_engine) as uow:
            create_upload_intent(
                uow, store, scope, body(), uuid.uuid4(), NOW, max_bytes_for=lambda _: MAX
            )
        return info.value

    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET roles = '{VIEWER}' "
                "WHERE project_id = :p AND user_id = :u"
            ),
            caller,
        )
    assert attempt().status == 403
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET active = false WHERE project_id = :p"), caller
        )
    assert attempt().status == 404
    assert rows(db_engine, pid) == (0, 0)


def test_upload_max_bytes_config(env: dict[str, str]) -> None:
    assert Settings.from_env(env).upload_max_bytes == MAX
    env["NANOBIM_UPLOAD_MAX_BYTES"] = "DEFAULT=100,DESIGN_DOCUMENT=50"
    s = Settings.from_env(env)
    assert s.max_bytes_for("CAD") == 100 and s.max_bytes_for("DESIGN_DOCUMENT") == 50
    for bad in ("FOO=1", "DESIGN_DOCUMENT=0", "DEFAULT=-5", "DEFAULT=x", "DEFAULT"):
        env["NANOBIM_UPLOAD_MAX_BYTES"] = bad
        with pytest.raises(ConfigError):
            Settings.from_env(env)


@pytest.mark.parametrize(
    ("file_name", "mime_type"),
    [
        ("viewpoint-x.png", "image/png"),
        ("viewpoint-x.jpg", "image/jpeg"),
        ("viewpoint-x.jpeg", "image/jpeg"),
    ],
)
def test_issue_evidence_allows_images_and_enforces_20_mib(
    client: TestClient, db_engine: Engine, file_name: str, mime_type: str
) -> None:
    _, pid, _, sub = setup(db_engine)
    limit = 20 * 1024 * 1024

    def evidence(**extra: Any) -> dict[str, Any]:
        fields = {"fileName": file_name, "mimeType": mime_type, **extra}
        return body(purpose="ISSUE_EVIDENCE", **fields)

    grant = post(client, pid, sub, evidence())
    assert grant.status_code == 201
    assert grant.json()["maxSizeBytes"] == limit
    assert post(client, pid, sub, evidence(sizeBytes=limit)).status_code == 201
    over = post(client, pid, sub, evidence(sizeBytes=limit + 1))
    assert (over.status_code, over.json()["code"]) == (422, "UPLOAD_TOO_LARGE")
    pdf = post(client, pid, sub, evidence(fileName="a.pdf", mimeType="application/pdf"))
    assert (pdf.status_code, pdf.json()["code"]) == (422, "UPLOAD_TYPE_NOT_ALLOWED")

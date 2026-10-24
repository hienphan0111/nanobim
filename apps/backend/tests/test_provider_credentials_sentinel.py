"""A submitted provider API key never leaves the vault ciphertext (BE-GAP-02 sentinel test)."""

from __future__ import annotations

import base64
import hashlib
import logging
import secrets
import uuid
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.leak_scan import (
    columns_containing,
    key_forms,
    log_text,
    response_text,
    scanned_columns,
    sha256_forms,
)
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_provider_credentials_put import ADMIN, KEK, good, put
from tests.test_settings_get import scope
from tests.test_settings_save import PROVIDER, save

SENTINEL = "sk-ant-SENTINEL-" + secrets.token_hex(24)
SECOND = "sk-ant-SENTINEL-" + secrets.token_hex(24)
TOO_LONG = SENTINEL + "k" * 4100


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env(
        {**env, "NANOBIM_OIDC_ISSUER": ISSUER, "NANOBIM_CREDENTIAL_KEK": KEK}
    )
    app = create_app(settings, signing_keys=Keys())
    cipher = app.state.credential_cipher
    app.state.uow_factory = lambda: SqlUnitOfWork(db_engine, cipher)
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def test_scanner_detects_a_planted_raw_key(db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, _ = user(db_engine, t)
    other = "sk-ant-SENTINEL-" + secrets.token_hex(24)
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO audit_records (id, tenant_id, project_id, actor_id, action, "
                "entity_id, entity_revision, outcome, correlation_id, occurred_at, reason) "
                "VALUES (gen_random_uuid(), :t, NULL, :u, 'putProviderCredential', "
                "gen_random_uuid(), 1, 'SUCCEEDED', gen_random_uuid(), now(), :r)"
            ),
            {"t": t, "u": uid, "r": f"planted {SENTINEL} here"},
        )
    assert columns_containing(db_engine, [SENTINEL, other]) == {
        ("audit_records", "reason", SENTINEL)
    }


def test_scanner_detects_each_form_in_new_public_table(db_engine: Engine) -> None:
    columns = {"note", "varying", "fixed", "doc", "binary_doc", "blob", "notes", "blobs"}
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE sentinel_scratch (note text, varying varchar, fixed char(256), "
                "doc json, binary_doc jsonb, blob bytea, notes text[], blobs bytea[])"
            )
        )
    try:
        for form in key_forms(SENTINEL):
            with db_engine.begin() as conn:
                conn.execute(text("TRUNCATE sentinel_scratch"))
                conn.execute(
                    text(
                        "INSERT INTO sentinel_scratch VALUES "
                        "(CAST(:s AS text), CAST(:s AS text), CAST(:s AS text), "
                        "json_build_object('key', CAST(:s AS text)), "
                        "jsonb_build_object('key', CAST(:s AS text)), "
                        ":b, ARRAY[CAST(:s AS text)], ARRAY[CAST(:b AS bytea)])"
                    ),
                    {"s": form, "b": form.encode()},
                )
            assert columns_containing(db_engine, [form, "absent-" + secrets.token_hex(24)]) == {
                ("sentinel_scratch", col, form) for col in columns
            }
    finally:
        with db_engine.begin() as conn:
            conn.execute(text("DROP TABLE sentinel_scratch"))


def test_scanner_detects_planted_sha256_in_every_form(
    client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    key = str(uuid.uuid4())
    resp = put(client, sub, good(SENTINEL), key)
    assert resp.status_code == 201
    conforms(client, "putProviderCredential", resp)
    forms = key_forms(SENTINEL)
    assert columns_containing(db_engine, forms) == set()
    digest = hashlib.sha256(SENTINEL.encode()).digest()
    try:
        with db_engine.begin() as conn:
            conn.execute(
                text("UPDATE idempotency_records SET request_hash = :h WHERE idem_key = :k"),
                {"h": digest, "k": key},
            )
        hits = columns_containing(db_engine, forms)
        assert {(tbl, col) for tbl, col, _ in hits} == {("idempotency_records", "request_hash")}
        assert {n for *_, n in hits} == {digest.hex()}
        with db_engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE idempotency_records SET request_hash = '\\x00', response_body = "
                    "jsonb_build_object('h', CAST(:h AS text)) WHERE idem_key = :k"
                ),
                {"h": base64.b64encode(digest).decode(), "k": key},
            )
        hits = columns_containing(db_engine, forms)
        assert {(tbl, col) for tbl, col, _ in hits} == {("idempotency_records", "response_body")}
    finally:
        # idempotency_records is not tenant-scoped; do not leave the planted hash behind.
        with db_engine.begin() as conn:
            conn.execute(text("DELETE FROM idempotency_records WHERE idem_key = :k"), {"k": key})


def test_scanner_covers_every_public_table(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        tables: set[str] = set(
            conn.execute(
                text(
                    "SELECT table_name FROM information_schema.tables "
                    "WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
                )
            ).scalars()
        )
    scanned = {tbl for tbl, _, _ in scanned_columns(db_engine)}
    assert {"idempotency_records", "audit_records", "provider_credentials"} <= scanned
    assert ("provider_credentials", "ciphertext", "bytea") in scanned_columns(db_engine)
    assert scanned <= tables


def test_api_key_never_leaves_the_vault(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    t = tenant(db_engine)
    admin_id, sub = user(db_engine, t)
    pid = project(db_engine, t)
    member(db_engine, t, pid, admin_id, "VIEWER")
    sid = scope(db_engine, t, "TENANT", t)
    exchanges: list[httpx.Response] = []

    def keep(resp: httpx.Response, status: int, op: str) -> httpx.Response:
        assert resp.status_code == status, resp.text
        conforms(client, op, resp)
        exchanges.append(resp)
        return resp

    def attach(refs: list[str], revision: int) -> httpx.Response:
        return keep(
            save(client, sub, sid, "TENANT", [PROVIDER], revision, claims=ADMIN, refs=refs),
            200,
            "saveSettings",
        )

    idem = str(uuid.uuid4())
    first = keep(put(client, sub, good(SENTINEL), idem), 201, "putProviderCredential")
    too_long = keep(put(client, sub, good(TOO_LONG)), 422, "putProviderCredential")
    assert SENTINEL not in too_long.text and TOO_LONG not in too_long.text
    replay = keep(put(client, sub, good(SENTINEL), idem), 201, "putProviderCredential")
    assert replay.json() == first.json()
    ref1 = first.json()["credentialRef"]

    attach([ref1], 1)
    got = keep(client.get(f"/v2/settings/{sid}", headers=token(sub)), 200, "getSettings")
    assert got.json()["credentialRefs"] == [ref1]
    keep(client.get(f"/v2/projects/{pid}/audit", headers=token(sub)), 200, "readAudit")

    second = keep(put(client, sub, good(SECOND)), 201, "putProviderCredential")
    ref2 = second.json()["credentialRef"]

    forms = key_forms(SENTINEL) | key_forms(SECOND) | key_forms(TOO_LONG)
    # Both ciphertexts are live here: the scan must see no plaintext inside them.
    assert columns_containing(db_engine, forms) == set()
    assert isinstance(client.app, FastAPI)
    with SqlUnitOfWork(db_engine, client.app.state.credential_cipher) as uow:
        assert uow.provider_credentials.reveal(t, ref1) == ("anthropic", SENTINEL)
        assert uow.provider_credentials.reveal(t, ref2) == ("anthropic", SECOND)

    attach([ref2], 2)  # rotation deletes ref1
    got = keep(client.get(f"/v2/settings/{sid}", headers=token(sub)), 200, "getSettings")
    assert got.json()["credentialRefs"] == [ref2]

    assert columns_containing(db_engine, forms) == set()
    seen = "\n".join(response_text(r) for r in exchanges)
    logs = log_text(caplog.records)
    assert logs
    for form in forms:
        assert form not in seen
        assert form not in logs
    assert sha256_forms(SENTINEL) <= forms

    # The same stored bytes, scanned for the ciphertext column explicitly.
    with db_engine.begin() as conn:
        blobs: list[Any] = list(
            conn.execute(
                text("SELECT ciphertext FROM provider_credentials WHERE ciphertext IS NOT NULL")
            ).scalars()
        )
    assert len(blobs) == 1 and SECOND.encode() not in bytes(blobs[0])

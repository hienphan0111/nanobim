"""A minted device token never leaves the response that issued it (sentinel test)."""

from __future__ import annotations

import base64
import hashlib
import logging
import uuid
from collections.abc import Iterable

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user
from tests.test_devices_enroll import enroll, payload
from tests.test_devices_rotate import rotate

ADMIN = {"realm_access": {"roles": ["nanobim-org-admin"]}}


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def _decoded_hex(tok: str) -> str:
    return base64.urlsafe_b64decode(tok + "=" * (-len(tok) % 4)).hex()


def _digests(tok: str) -> set[str]:
    raw = hashlib.sha256(tok.encode("utf-8")).digest()
    return {
        raw.hex(),
        base64.b64encode(raw).decode("ascii"),
        base64.urlsafe_b64encode(raw).decode("ascii"),
        base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii"),
    }


def tables_containing(engine: Engine, needles: Iterable[str]) -> set[tuple[str, str]]:
    """(table, needle) pairs where a needle occurs in the text of any row of any public table."""
    wanted = list(needles)
    found: set[tuple[str, str]] = set()
    with engine.begin() as conn:
        names: list[str] = list(
            conn.execute(
                text(
                    "SELECT table_name FROM information_schema.tables "
                    "WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
                )
            ).scalars()
        )
        for name in names:
            rows: list[str] = list(
                conn.execute(text(f'SELECT t::text FROM public."{name}" t')).scalars().all()
            )
            blob = "\n".join(rows)
            found.update((name, n) for n in wanted if n in blob)
    return found


def log_text(records: Iterable[logging.LogRecord]) -> str:
    return "\n".join(f"{r.getMessage()}\n{r.msg}\n{r.args}\n{r.exc_text}" for r in records)


def response_text(resp: httpx.Response) -> str:
    return resp.text + "\n" + "\n".join(f"{k}: {v}" for k, v in resp.headers.items())


def issued(resp: httpx.Response) -> str:
    assert resp.status_code in (200, 201), resp.text
    value: str = resp.json()["credential"]["token"]
    return value


def test_scanner_detects_a_planted_token(db_engine: Engine) -> None:
    planted = "planted-" + uuid.uuid4().hex
    with db_engine.begin() as conn:
        conn.execute(text("CREATE TABLE sentinel_scratch (note text)"))
        conn.execute(text("INSERT INTO sentinel_scratch VALUES (:v)"), {"v": f"x {planted} y"})
    try:
        assert tables_containing(db_engine, [planted, "absent-" + uuid.uuid4().hex]) == {
            ("sentinel_scratch", planted)
        }
    finally:
        with db_engine.begin() as conn:
            conn.execute(text("DROP TABLE sentinel_scratch"))


def test_scanner_detects_token_in_idempotency_body(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    tok = issued(enroll(client, sub, payload()))
    assert tables_containing(db_engine, [tok, _decoded_hex(tok)]) == set()
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE idempotency_records "
                "SET response_body = jsonb_build_object('t', CAST(:t AS text))"
            ),
            {"t": tok},
        )
    assert {name for name, _ in tables_containing(db_engine, [tok])} == {"idempotency_records"}


def test_log_and_response_scanners_see_a_token(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    logging.getLogger("some.module").debug("issued %s", "tok-123")
    assert "tok-123" in log_text(caplog.records)


def test_minted_tokens_never_leak(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    logging.getLogger().setLevel(logging.DEBUG)
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    _, admin_sub = user(db_engine, t)
    body = payload()
    device_id = body["deviceId"]
    enroll_key, rotate_key, revoke_key = (str(uuid.uuid4()) for _ in range(3))

    exchanges: list[tuple[httpx.Response, set[str]]] = []
    minted: list[str] = []

    def record(resp: httpx.Response, *, issues: bool) -> httpx.Response:
        if issues:
            minted.append(issued(resp))
        else:
            assert resp.status_code == 200, resp.text
        exchanges.append((resp, {minted[-1]} if issues else set()))
        return resp

    record(enroll(client, sub, body, enroll_key), issues=True)
    record(enroll(client, sub, body, enroll_key), issues=True)
    record(rotate(client, minted[-1], device_id, rotate_key), issues=True)
    record(rotate(client, minted[-1], device_id, rotate_key), issues=True)
    own = client.get("/v2/devices", headers=token(sub))
    admin = client.get("/v2/devices", headers=token(admin_sub, claims=ADMIN))
    for listing in (own, admin):
        record(listing, issues=False)
    assert len(own.json()["items"]) == 1
    for _ in range(2):
        resp = client.post(
            f"/v2/devices/{device_id}/revocations",
            headers={**token(sub), "Idempotency-Key": revoke_key},
        )
        record(resp, issues=False)
    # Revoked: every minted token is dead.
    for tok in minted:
        assert rotate(client, tok, device_id).status_code == 401

    assert len(set(minted)) == 4
    for resp, own_tokens in exchanges:
        seen = response_text(resp)
        for tok in minted:
            if tok not in own_tokens:
                assert tok not in seen
    everything = "\n".join(response_text(r) for r, _ in exchanges)
    logs = log_text(caplog.records)
    assert logs
    for tok in minted:
        for digest in _digests(tok):
            assert digest not in everything
            assert digest not in logs
        assert tok not in logs
    needles = [n for tok in minted for n in (tok, _decoded_hex(tok))]
    assert tables_containing(db_engine, needles) == set()

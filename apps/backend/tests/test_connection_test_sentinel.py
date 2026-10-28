"""The decrypted provider key exists only in the string handed to the probe (decision 5).

Every ``testConnection`` outcome runs through the real ``HttpxProviderProbe`` on a mock transport
that echoes the key back; no form of the key, nor the echoed provider text, may reach a response,
a DEBUG log, a database column, an idempotency record or an audit row.
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.provider_probe import HttpxProviderProbe
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.leak_scan import columns_containing, key_forms, log_text, response_text, sha256_forms
from tests.test_authorization import ISSUER, NOW, Keys, tenant, user
from tests.test_connection_test import KEK, chash, post
from tests.test_provider_credentials_put import good, put
from tests.test_settings_get import scope
from tests.test_settings_save import ADMIN, save

BASE = "https://llm.example.test"
LINK_LOCAL = "https://169.254.169.254"
LOGGERS = ("nanobim_backend", "httpx", "httpcore")


def make_values(kind: str, base_url: str, model: bool = True) -> dict[str, str]:
    values = {"provider.kind": kind, "provider.baseUrl": base_url}
    if model:
        values["provider.model.default"] = "model-x"
    return values


@dataclass
class Provider:
    """Mock provider: records the auth header of each request and echoes the key back."""

    key: str
    echo: str
    behaviour: Callable[[httpx.Request, Provider], httpx.Response]
    seen: list[str] = field(default_factory=list)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        auth = request.headers.get("x-api-key") or request.headers.get("authorization", "")
        self.seen.append(auth)
        return self.behaviour(request, self)


def reply(status: int) -> Callable[[httpx.Request, Provider], httpx.Response]:
    def behaviour(request: httpx.Request, p: Provider) -> httpx.Response:
        headers = {"x-echo-key": p.key, "x-echo-text": p.echo, "x-request-id": f"{p.echo}"}
        if status == 301:
            headers["location"] = f"{BASE}/moved?key={p.key}&t={p.echo}"
        body = {"error": {"message": f"bad key {p.key}: {p.echo}"}, "echo": p.echo}
        return httpx.Response(status, json=body, headers=headers)

    return behaviour


def raises(make: Callable[[str, httpx.Request], Exception]) -> Any:
    def behaviour(request: httpx.Request, p: Provider) -> httpx.Response:
        raise make(f"{p.key} {p.echo}", request)

    return behaviour


@dataclass
class Row:
    name: str
    behaviour: Callable[[httpx.Request, Provider], httpx.Response]
    expect: str  # state, or error code for FAILED
    kind: str = "anthropic"
    base_url: str = BASE
    probes: bool = True


PROBE_ROWS = [
    Row("200", reply(200), "READY"),
    Row("200-openai", reply(200), "READY", kind="openai"),
    Row("401", reply(401), "PROVIDER_AUTH_FAILED"),
    Row("403", reply(403), "PROVIDER_AUTH_FAILED", kind="openai_compatible"),
    Row("404", reply(404), "PROVIDER_MODEL_NOT_FOUND"),
    Row("429", reply(429), "PROVIDER_RATE_LIMITED"),
    Row("301", reply(301), "PROVIDER_REJECTED"),
    Row("418", reply(418), "PROVIDER_REJECTED"),
    Row("500", reply(500), "PROVIDER_UNREACHABLE"),
    Row(
        "connect-timeout",
        raises(lambda m, r: httpx.ConnectTimeout(m, request=r)),
        "PROVIDER_UNREACHABLE",
    ),
    Row(
        "connect-error",
        raises(lambda m, r: httpx.ConnectError(m, request=r)),
        "PROVIDER_UNREACHABLE",
    ),
    Row("key-in-exception", raises(lambda m, r: RuntimeError(m)), "PROVIDER_UNREACHABLE"),
    Row("link-local", reply(200), "PROVIDER_UNREACHABLE", base_url=LINK_LOCAL, probes=False),
]


class Rig:
    def __init__(self, env: dict[str, str], engine: Engine) -> None:
        self.engine = engine
        self.key = f"sk-sentinel-{uuid.uuid4()}"
        self.echo = f"provider-says-{uuid.uuid4()}"
        self.provider = Provider(self.key, self.echo, reply(200))
        probe = HttpxProviderProbe(transport=httpx.MockTransport(self.provider))
        settings = Settings.from_env(
            {**env, "NANOBIM_OIDC_ISSUER": ISSUER, "NANOBIM_CREDENTIAL_KEK": KEK}
        )
        app = create_app(settings, signing_keys=Keys(), provider_probe=probe)
        cipher = app.state.credential_cipher
        app.state.uow_factory = lambda: SqlUnitOfWork(engine, cipher)
        app.state.clock = lambda: NOW
        self.client = TestClient(app)
        self.cipher = cipher
        self.responses: list[httpx.Response] = []
        self.tenant = tenant(engine)
        _, self.sub = user(engine, self.tenant)
        self.sid = scope(engine, self.tenant, "TENANT", self.tenant)
        self.values: dict[str, str] = {}

    def keep(self, resp: httpx.Response) -> httpx.Response:
        self.responses.append(resp)
        return resp

    def configure(
        self, kind: str, values: dict[str, str], extra_keys: tuple[str, ...] = ()
    ) -> None:
        self.values = values
        refs = []
        for secret in (self.key, *extra_keys):
            created = self.keep(put(self.client, self.sub, good(secret, kind)))
            assert created.status_code == 201, created.text
            refs.append(created.json()["credentialRef"])
        items = [{"key": k, "value": v} for k, v in values.items()]
        saved = self.keep(
            save(self.client, self.sub, self.sid, "TENANT", items, 1, claims=ADMIN, refs=refs[:1])
        )
        assert saved.status_code == 200, saved.text
        for ref in refs[1:]:  # a second same-kind credential, attached as the repo tests do
            with SqlUnitOfWork(self.engine, self.cipher) as uow:
                attached = uow.provider_credentials.attached(self.tenant, self.sid)
                ids = [c.id for c in attached] + [uuid.UUID(ref[len("cred_") :])]
                uow.provider_credentials.attach(self.tenant, self.sid, ids)

    def test(self, key: uuid.UUID | None = None, **over: object) -> httpx.Response:
        payload = {
            "configHash": chash(self.values),
            "profileId": str(self.sid),
            "kind": "PROVIDER",
            "syntheticOnly": "REQUIRED",
            **over,
        }
        return self.keep(post(self.client, self.sub, self.sid, payload, key))

    def assert_clean(self, caplog: pytest.LogCaptureFixture, extra: tuple[str, ...] = ()) -> None:
        forms: set[str] = set()
        for secret in (self.key, *extra):
            forms |= key_forms(secret) | sha256_forms(secret)
        needles = forms | {self.echo}
        seen = "\n".join(response_text(r) for r in self.responses)
        logs = log_text(caplog.records)
        for needle in needles:
            assert needle not in seen
            assert needle not in logs
        # Ciphertext columns hold the encrypted key only: no plaintext form appears there either.
        assert columns_containing(self.engine, needles) == set()


@pytest.fixture
def rig(env: dict[str, str], db_engine: Engine, caplog: pytest.LogCaptureFixture) -> Rig:
    for name in LOGGERS:
        caplog.set_level(logging.DEBUG, logger=name)
    caplog.set_level(logging.DEBUG)
    return Rig(env, db_engine)


def auth_ok(rig: Rig, kind: str) -> bool:
    expected = rig.key if kind == "anthropic" else f"Bearer {rig.key}"
    return rig.provider.seen == [expected]


@pytest.mark.parametrize("row", PROBE_ROWS, ids=lambda r: r.name)
def test_probe_outcomes_never_leak_the_key(
    rig: Rig, caplog: pytest.LogCaptureFixture, row: Row
) -> None:
    rig.provider.behaviour = row.behaviour
    rig.configure(row.kind, make_values(row.kind, row.base_url))
    resp = rig.test()
    assert resp.status_code == 200, resp.text
    out = resp.json()
    got = out["state"] if out["state"] != "FAILED" else out["error"]["code"]
    assert got == row.expect
    if row.probes:
        assert auth_ok(rig, row.kind)  # positive control: the key did reach the provider, once
    else:
        assert rig.provider.seen == []
    assert caplog.records
    rig.assert_clean(caplog)


def test_replay_returns_the_stored_result_without_probing(
    rig: Rig, caplog: pytest.LogCaptureFixture
) -> None:
    rig.configure("anthropic", make_values("anthropic", BASE))
    key = uuid.uuid4()
    first = rig.test(key)
    replay = rig.test(key)
    assert replay.json() == first.json()
    assert auth_ok(rig, "anthropic")
    rig.assert_clean(caplog)


def test_not_configured(rig: Rig, caplog: pytest.LogCaptureFixture) -> None:
    rig.configure("anthropic", make_values("anthropic", BASE, model=False))
    resp = rig.test()
    assert resp.json()["error"]["code"] == "PROVIDER_NOT_CONFIGURED"
    assert rig.provider.seen == []
    rig.assert_clean(caplog)


def test_ambiguous_credentials(rig: Rig, caplog: pytest.LogCaptureFixture) -> None:
    second = f"sk-sentinel-{uuid.uuid4()}"
    rig.configure("anthropic", make_values("anthropic", BASE), extra_keys=(second,))
    resp = rig.test()
    assert resp.json()["error"]["code"] == "PROVIDER_CREDENTIAL_AMBIGUOUS"
    assert rig.provider.seen == []
    rig.assert_clean(caplog, extra=(second,))


def test_capability_not_enabled(rig: Rig, caplog: pytest.LogCaptureFixture) -> None:
    rig.configure("anthropic", make_values("anthropic", BASE))
    resp = rig.test(kind="MCP", configHash="0" * 64)
    assert resp.json()["state"] == "CAPABILITY_NOT_ENABLED"
    assert rig.provider.seen == []
    rig.assert_clean(caplog)


def test_config_hash_mismatch(rig: Rig, caplog: pytest.LogCaptureFixture) -> None:
    rig.configure("anthropic", make_values("anthropic", BASE))
    resp = rig.test(configHash="a" * 64)
    assert resp.status_code == 409 and resp.json()["code"] == "CONFIG_HASH_MISMATCH"
    assert rig.provider.seen == []
    rig.assert_clean(caplog)

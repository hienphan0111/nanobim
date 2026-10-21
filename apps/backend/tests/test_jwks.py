"""``HttpJwksKeySource`` with a fake HTTP transport and clock."""

from __future__ import annotations

import json
from http.client import IncompleteRead
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import Depends
from fastapi.testclient import TestClient

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.main import create_app
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.ports import SigningKeysUnavailable
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.jwks import HttpJwksKeySource

ISSUER = "https://localhost:8443/realms/nanobim-dev"
PRIVATE = rsa.generate_private_key(public_exponent=65537, key_size=2048)


class FakeHttp:
    def __init__(self, issuer: str = ISSUER, jwks_uri: str | None = None) -> None:
        self.issuer = issuer
        self.jwks_uri = jwks_uri or ISSUER + "/protocol/openid-connect/certs"
        self.calls: list[str] = []
        self.error: Exception | None = None
        jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(PRIVATE.public_key()))
        self.jwks = {"keys": [{**jwk, "kid": "k1", "use": "sig", "alg": "RS256"}]}

    def __call__(self, url: str, timeout: float) -> bytes:
        assert timeout == 5.0
        self.calls.append(url)
        if self.error:
            raise self.error
        if url.endswith("/.well-known/openid-configuration"):
            return json.dumps({"issuer": self.issuer, "jwks_uri": self.jwks_uri}).encode()
        return json.dumps(self.jwks).encode()


class Clock:
    now = 1000.0

    def __call__(self) -> float:
        return self.now


def source(http: FakeHttp, clock: Clock | None = None, **kw: Any) -> HttpJwksKeySource:
    return HttpJwksKeySource(ISSUER, fetch=http, clock=clock or Clock(), **kw)


def test_loads_and_caches_keys() -> None:
    http, clock = FakeHttp(), Clock()
    keys = source(http, clock)
    assert keys.get_key("k1") is not None
    assert keys.get_key("k1") is not None
    assert http.calls == [
        ISSUER + "/.well-known/openid-configuration",
        ISSUER + "/protocol/openid-connect/certs",
    ]
    clock.now += 601
    assert keys.get_key("k1") is not None
    assert len(http.calls) == 4


def test_discovery_issuer_mismatch_fails_closed() -> None:
    with pytest.raises(SigningKeysUnavailable):
        source(FakeHttp(issuer="https://evil.example")).get_key("k1")


@pytest.mark.parametrize(
    "uri",
    [
        "http://idp.example/certs",
        "http://localhost/certs",
        "ftp://idp.example/certs",
        "file:///etc/passwd",
    ],
)
def test_rejects_insecure_jwks_uri(uri: str) -> None:
    http = FakeHttp(jwks_uri=uri)
    with pytest.raises(SigningKeysUnavailable):
        source(http).get_key("k1")
    assert len(http.calls) == 1  # the JWKS itself was never requested


@pytest.mark.parametrize(
    "override", [None, "https://keycloak:8443/.well-known/openid-configuration"]
)
def test_malformed_jwks_url_is_dependency_unavailable(override: str | None) -> None:
    http = FakeHttp(jwks_uri="https://[")
    with pytest.raises(SigningKeysUnavailable):
        source(http, discovery_url=override).get_key("k1")
    assert len(http.calls) == 1


def test_allows_http_on_127_0_0_1() -> None:
    http = FakeHttp(jwks_uri="http://127.0.0.1:9/certs")
    assert source(http).get_key("k1") is not None


def test_unknown_kids_refetch_at_most_once_per_minute() -> None:
    http, clock = FakeHttp(), Clock()
    keys = source(http, clock)
    assert keys.get_key("k1") is not None
    base = len(http.calls)
    for i in range(100):
        clock.now += 0.5
        assert keys.get_key(f"random-{i}") is None
    assert len(http.calls) - base == 0
    clock.now += 60
    assert keys.get_key("random-x") is None
    assert len(http.calls) - base == 2  # exactly one more refetch


def test_discovery_url_override_rewrites_jwks_host() -> None:
    http = FakeHttp()
    discovery = "https://keycloak:8443/realms/nanobim-dev/.well-known/openid-configuration"
    keys = HttpJwksKeySource(ISSUER, discovery, fetch=http, clock=Clock())
    assert keys.get_key("k1") is not None
    assert http.calls == [
        discovery,
        "https://keycloak:8443/realms/nanobim-dev/protocol/openid-connect/certs",
    ]


def test_discovery_url_override_still_requires_issuer_equality() -> None:
    http = FakeHttp(issuer="https://keycloak:8443/realms/nanobim-dev")
    discovery = "https://keycloak:8443/realms/nanobim-dev/.well-known/openid-configuration"
    with pytest.raises(SigningKeysUnavailable):
        HttpJwksKeySource(ISSUER, discovery, fetch=http, clock=Clock()).get_key("k1")


@pytest.mark.parametrize("error", [TimeoutError("timed out"), IncompleteRead(b"", 100)])
def test_fetch_failure_is_unavailable_then_503(env: dict[str, str], error: Exception) -> None:
    http = FakeHttp()
    http.error = error
    keys = source(http)
    with pytest.raises(SigningKeysUnavailable):
        keys.get_key("k1")
    app = create_app(Settings.from_env(env), signing_keys=keys)

    @app.get("/_whoami")
    def whoami(p: Principal = Depends(current_principal)) -> dict[str, str]:  # noqa: B008
        return {"sub": p.subject}

    token = jwt.encode({"sub": "u"}, PRIVATE, algorithm="RS256", headers={"kid": "k1"})
    response = TestClient(app).get("/_whoami", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 503
    assert response.json()["code"] == "DEPENDENCY_UNAVAILABLE"
    assert response.json()["retryable"] is True


def test_end_to_end_with_discovery_override(env: dict[str, str]) -> None:
    http = FakeHttp()
    discovery = "https://keycloak:8443/realms/nanobim-dev/.well-known/openid-configuration"
    settings = Settings.from_env(
        {**env, "NANOBIM_OIDC_ISSUER": ISSUER, "NANOBIM_OIDC_DISCOVERY_URL": discovery}
    )
    assert settings.oidc_discovery_url == discovery
    keys = HttpJwksKeySource(
        settings.oidc_issuer, settings.oidc_discovery_url, fetch=http, clock=Clock()
    )
    app = create_app(settings, signing_keys=keys)

    @app.get("/_whoami")
    def whoami(p: Principal = Depends(current_principal)) -> dict[str, str]:  # noqa: B008
        return {"sub": p.subject}

    import time

    token = jwt.encode(
        {"iss": ISSUER, "aud": "nanobim-api", "sub": "u1", "exp": int(time.time()) + 300},
        PRIVATE,
        algorithm="RS256",
        headers={"kid": "k1"},
    )
    response = TestClient(app).get("/_whoami", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 200
    assert response.json() == {"sub": "u1"}

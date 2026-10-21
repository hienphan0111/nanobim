"""Bearer access-token verification: pure verifier plus the FastAPI dependency."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from fastapi import Depends
from fastapi.testclient import TestClient

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.main import create_app
from nanobim_backend.app.auth import InvalidToken, Principal, verify_access_token
from nanobim_backend.app.messages import message_for
from nanobim_backend.app.ports import PublicKey, SigningKeysUnavailable
from nanobim_backend.infra.config import Settings

ISSUER = "https://idp.example"
AUDIENCE = "nanobim-api"
NOW = datetime(2026, 10, 21, 12, 0, 0, tzinfo=UTC)
PRIVATE = rsa.generate_private_key(public_exponent=65537, key_size=2048)
PUBLIC = PRIVATE.public_key()
EC_PRIVATE = ec.generate_private_key(ec.SECP256R1())


class FakeKeys:
    def __init__(self, keys: dict[str, PublicKey] | None = None) -> None:
        self.keys: dict[str, PublicKey] = {"k1": PUBLIC} if keys is None else keys
        self.unavailable = False

    def get_key(self, kid: str) -> PublicKey | None:
        if self.unavailable:
            raise SigningKeysUnavailable("down")
        return self.keys.get(kid)


def claims(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": "user-1",
        "jti": "tok-1",
        "exp": int(NOW.timestamp()) + 300,
    }
    base.update(overrides)
    return {k: v for k, v in base.items() if v is not None}


def sign(payload: dict[str, Any], kid: str | None = "k1", alg: str = "RS256") -> str:
    headers = {"kid": kid} if kid else {}
    return jwt.encode(payload, PRIVATE, algorithm=alg, headers=headers)


def ts(delta: int) -> int:
    return int(NOW.timestamp()) + delta


def test_valid_token_yields_principal() -> None:
    principal = verify_access_token(sign(claims()), FakeKeys(), ISSUER, AUDIENCE, NOW)
    assert principal == Principal(ISSUER, "user-1", "tok-1", datetime.fromtimestamp(ts(300), UTC))


def test_audience_list_and_missing_jti() -> None:
    token = sign(claims(aud=["other", AUDIENCE], jti=None))
    principal = verify_access_token(token, FakeKeys(), ISSUER, AUDIENCE, NOW)
    assert principal.token_id is None


def test_expired_within_leeway_is_accepted() -> None:
    token = sign(claims(exp=ts(-59)))
    assert verify_access_token(token, FakeKeys(), ISSUER, AUDIENCE, NOW, 60).subject == "user-1"


@pytest.mark.parametrize("leeway", [-1, 301])
def test_leeway_is_bounded(leeway: int) -> None:
    with pytest.raises(ValueError):
        verify_access_token(sign(claims()), FakeKeys(), ISSUER, AUDIENCE, NOW, leeway)


def bad_tokens() -> dict[str, str]:
    payload = sign(claims()).split(".")
    other = sign(claims(sub="admin")).split(".")
    pem = PUBLIC.public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return {
        "alg_none": jwt.encode(claims(), "", algorithm="none", headers={"kid": "k1"}),
        "hs256_with_public_key": _hs256(pem),
        "wrong_iss": sign(claims(iss="https://evil.example")),
        "wrong_aud": sign(claims(aud="someone-else")),
        "device_aud": sign(claims(aud="mach-agent")),
        "missing_exp": sign(claims(exp=None)),
        "expired": sign(claims(exp=ts(-61))),
        "nbf_future": sign(claims(nbf=ts(61))),
        "missing_sub": sign(claims(sub=None)),
        "empty_sub": sign(claims(sub="")),
        "unknown_kid": sign(claims(), kid="nope"),
        "missing_kid": sign(claims(), kid=None),
        "tampered": ".".join([payload[0], other[1], payload[2]]),
        "garbage": "not-a-jwt",
        "key_algorithm_mismatch": jwt.encode(
            claims(), EC_PRIVATE, algorithm="ES256", headers={"kid": "k1"}
        ),
        "exp_out_of_datetime_range": sign(claims(exp=1e30)),
        "exp_integer_overflow": sign(claims(exp=10**400)),
        "iat_future": sign(claims(iat=ts(61))),
        "null_iat": sign({**claims(), "iat": None}),
        "null_nbf": sign({**claims(), "nbf": None}),
    }


def _hs256(secret: bytes) -> str:
    import base64
    import hashlib
    import hmac
    import json

    def b64(raw: bytes) -> bytes:
        return base64.urlsafe_b64encode(raw).rstrip(b"=")

    head = b64(json.dumps({"alg": "HS256", "typ": "JWT", "kid": "k1"}).encode())
    body = b64(json.dumps(claims()).encode())
    sig = b64(hmac.new(secret, head + b"." + body, hashlib.sha256).digest())
    return b".".join([head, body, sig]).decode()


@pytest.mark.parametrize("name", list(bad_tokens()))
def test_verifier_rejects(name: str) -> None:
    with pytest.raises(InvalidToken):
        verify_access_token(bad_tokens()[name], FakeKeys(), ISSUER, AUDIENCE, NOW, 60)


# --- HTTP dependency -------------------------------------------------------------------------


@pytest.fixture
def keys() -> FakeKeys:
    return FakeKeys()


@pytest.fixture
def client(env: dict[str, str], keys: FakeKeys) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=keys)
    app.state.clock = lambda: NOW

    @app.get("/_whoami")
    def whoami(principal: Principal = Depends(current_principal)) -> dict[str, str]:  # noqa: B008
        return {"issuer": principal.issuer, "subject": principal.subject}

    return TestClient(app)


def test_valid_request(client: TestClient) -> None:
    response = client.get("/_whoami", headers={"Authorization": "bEaReR " + sign(claims())})
    assert response.status_code == 200
    assert response.json() == {"issuer": ISSUER, "subject": "user-1"}


def test_es256_request_and_rsa_token_with_ec_key(client: TestClient, keys: FakeKeys) -> None:
    keys.keys["k1"] = EC_PRIVATE.public_key()
    token = jwt.encode(claims(), EC_PRIVATE, algorithm="ES256", headers={"kid": "k1"})
    response = client.get("/_whoami", headers={"Authorization": "Bearer " + token})
    assert response.status_code == 200
    assert response.json() == {"issuer": ISSUER, "subject": "user-1"}

    response = client.get("/_whoami", headers={"Authorization": "Bearer " + sign(claims())})
    assert response.status_code == 401
    assert response.headers["WWW-Authenticate"] == "Bearer"
    assert response.json()["message"] == message_for("UNAUTHENTICATED")


def request_cases() -> dict[str, list[tuple[str, str]]]:
    good = sign(claims())
    cases: dict[str, list[tuple[str, str]]] = {
        "missing": [],
        "basic": [("Authorization", "Basic dXNlcjpwdw==")],
        "two_headers": [("Authorization", "Bearer " + good), ("Authorization", "Bearer " + good)],
        "empty_token": [("Authorization", "Bearer ")],
        "scheme_only": [("Authorization", "Bearer")],
        "oversized": [("Authorization", "Bearer " + "a" * 9 * 1024)],
    }
    for name, token in bad_tokens().items():
        cases[name] = [("Authorization", "Bearer " + token)]
    return cases


@pytest.mark.parametrize("name", list(request_cases()))
def test_rejections_are_uniform(client: TestClient, name: str) -> None:
    response = client.get("/_whoami", headers=request_cases()[name])
    assert response.status_code == 401
    assert response.headers["WWW-Authenticate"] == "Bearer"
    body = response.json()
    assert body["code"] == "UNAUTHENTICATED"
    assert body["message"] == message_for("UNAUTHENTICATED")
    assert body["retryable"] is False
    assert set(body) == {"code", "message", "correlationId", "retryable"}


def test_unreachable_jwks_is_503(client: TestClient, keys: FakeKeys) -> None:
    keys.unavailable = True
    response = client.get("/_whoami", headers={"Authorization": "Bearer " + sign(claims())})
    assert response.status_code == 503
    assert response.json()["code"] == "DEPENDENCY_UNAVAILABLE"
    assert response.json()["retryable"] is True


def test_token_never_logged_or_returned(
    client: TestClient, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    tokens = [*bad_tokens().values(), sign(claims())]
    for token in tokens:
        response = client.get("/_whoami", headers={"Authorization": "Bearer " + token})
        assert token not in response.text
    for token in tokens:
        assert all(token not in r.getMessage() for r in caplog.records)
        assert all(token not in str(r.__dict__) for r in caplog.records)

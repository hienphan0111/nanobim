"""Access-token verification into a request ``Principal`` (pure: no HTTP framework)."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import jwt
from cryptography.hazmat.primitives.asymmetric.ec import EllipticCurvePublicKey
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPublicKey

from nanobim_backend.app.ports import SigningKeySource

ALLOWED_ALGORITHMS = ("RS256", "ES256")
DEFAULT_LEEWAY_SECONDS = 60
MAX_LEEWAY_SECONDS = 300


class InvalidToken(Exception):
    """The token failed verification; ``category`` is for debug logs only, never the response."""

    def __init__(self, category: str) -> None:
        super().__init__(category)
        self.category = category


@dataclass(frozen=True)
class Principal:
    issuer: str
    subject: str
    token_id: str | None
    expires_at: datetime
    name: str | None = None
    preferred_username: str | None = None
    email: str | None = None
    realm_roles: frozenset[str] = frozenset()


def _realm_roles(claims: dict[str, Any]) -> frozenset[str]:
    """``realm_access.roles`` string entries; a malformed claim yields none (never rejects)."""
    access = claims.get("realm_access")
    roles = access.get("roles") if isinstance(access, dict) else None
    if not isinstance(roles, list):
        return frozenset()
    return frozenset(role for role in roles if isinstance(role, str))


def _claim_text(claims: dict[str, Any], name: str) -> str | None:
    """A profile claim as given, or None when absent or not a string (never rejects a token)."""
    value = claims.get(name)
    return value if isinstance(value, str) else None


def _number(claims: dict[str, Any], name: str, required: bool) -> float | None:
    if name not in claims:
        if required:
            raise InvalidToken(f"missing_{name}")
        return None
    value = claims[name]
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise InvalidToken(f"bad_{name}")
    try:
        number = float(value)
    except OverflowError:
        raise InvalidToken(f"bad_{name}") from None
    if not math.isfinite(number):
        raise InvalidToken(f"bad_{name}")
    return number


def verify_access_token(
    token: str,
    keys: SigningKeySource,
    issuer: str,
    audience: str,
    now: datetime,
    leeway_seconds: int = DEFAULT_LEEWAY_SECONDS,
) -> Principal:
    """Verify signature, ``iss``, ``aud``, ``exp``/``nbf``/``iat`` and ``sub``.

    Raises ``InvalidToken`` for any invalid token; ``SigningKeysUnavailable`` propagates.
    """
    if not 0 <= leeway_seconds <= MAX_LEEWAY_SECONDS:
        raise ValueError(f"leeway_seconds must be within 0..{MAX_LEEWAY_SECONDS}")
    try:
        header = jwt.get_unverified_header(token)
        alg = header.get("alg")
        if alg not in ALLOWED_ALGORITHMS:
            raise InvalidToken("alg_not_allowed")
        kid = header.get("kid")
        if not isinstance(kid, str) or not kid:
            raise InvalidToken("missing_kid")
        key = keys.get_key(kid)
        if key is None:
            raise InvalidToken("unknown_kid")
        if (alg == "RS256" and not isinstance(key, RSAPublicKey)) or (
            alg == "ES256" and not isinstance(key, EllipticCurvePublicKey)
        ):
            raise InvalidToken("key_algorithm_mismatch")
        # Time claims are checked below against the injected ``now``, not the wall clock.
        claims: dict[str, Any] = jwt.decode(
            token,
            key,
            algorithms=[alg],
            audience=audience,
            issuer=issuer,
            options={
                "require": ["exp", "iss", "aud", "sub"],
                "verify_exp": False,
                "verify_nbf": False,
                "verify_iat": False,
            },
        )
    except jwt.PyJWTError as exc:
        raise InvalidToken(type(exc).__name__) from None
    if claims.get("iss") != issuer:
        raise InvalidToken("bad_iss")
    subject = claims.get("sub")
    if not isinstance(subject, str) or not subject.strip():
        raise InvalidToken("bad_sub")
    token_id = claims.get("jti")
    if token_id is not None and not isinstance(token_id, str):
        raise InvalidToken("bad_jti")
    moment = now.timestamp()
    exp = _number(claims, "exp", True)
    nbf = _number(claims, "nbf", False)
    iat = _number(claims, "iat", False)
    assert exp is not None
    if exp <= moment - leeway_seconds:
        raise InvalidToken("expired")
    if nbf is not None and nbf > moment + leeway_seconds:
        raise InvalidToken("not_yet_valid")
    if iat is not None and iat > moment + leeway_seconds:
        raise InvalidToken("issued_in_future")
    try:
        expires_at = datetime.fromtimestamp(exp, UTC)
    except (OverflowError, OSError, ValueError):
        raise InvalidToken("bad_exp") from None
    return Principal(
        issuer=issuer,
        subject=subject,
        token_id=token_id,
        expires_at=expires_at,
        name=_claim_text(claims, "name"),
        preferred_username=_claim_text(claims, "preferred_username"),
        email=_claim_text(claims, "email"),
        realm_roles=_realm_roles(claims),
    )

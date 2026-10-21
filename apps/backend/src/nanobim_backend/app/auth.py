"""Access-token verification into a request ``Principal`` (pure: no HTTP framework)."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import jwt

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


def _number(claims: dict[str, Any], name: str, required: bool) -> float | None:
    value = claims.get(name)
    if value is None:
        if required:
            raise InvalidToken(f"missing_{name}")
        return None
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise InvalidToken(f"bad_{name}")
    return float(value)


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
    return Principal(
        issuer=issuer,
        subject=subject,
        token_id=token_id,
        expires_at=datetime.fromtimestamp(exp, UTC),
    )

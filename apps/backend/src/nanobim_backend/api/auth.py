"""FastAPI dependency turning ``Authorization: Bearer`` into a verified ``Principal``."""

from __future__ import annotations

import logging
from datetime import UTC, datetime

from fastapi import Request

from nanobim_backend.app.auth import InvalidToken, Principal, verify_access_token
from nanobim_backend.app.device_auth import DevicePrincipal, authenticate_device
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.messages import DEPENDENCY_UNAVAILABLE, UNAUTHENTICATED
from nanobim_backend.app.ports import SigningKeySource, SigningKeysUnavailable

MAX_TOKEN_BYTES = 8 * 1024
LEEWAY_SECONDS = 60

logger = logging.getLogger(__name__)


def _unauthenticated(category: str) -> AppError:
    # Only the category is logged (debug); the token and the failed check are never exposed.
    logger.debug("authentication failed category=%s", category)
    return AppError(
        401,
        UNAUTHENTICATED,
        "unauthenticated",
        False,
        headers={"WWW-Authenticate": "Bearer"},
    )


def _bearer_token(request: Request) -> str:
    values = request.headers.getlist("authorization")
    if len(values) != 1:
        raise _unauthenticated("authorization_header_count")
    scheme, _, token = values[0].partition(" ")
    if scheme.lower() != "bearer":
        raise _unauthenticated("scheme")
    if not token or token != token.strip() or any(c.isspace() for c in token):
        raise _unauthenticated("token_format")
    if len(token.encode("latin-1", errors="replace")) > MAX_TOKEN_BYTES:
        raise _unauthenticated("token_too_large")
    return token


def current_principal(request: Request) -> Principal:
    token = _bearer_token(request)
    state = request.app.state
    keys: SigningKeySource = state.signing_keys
    now = datetime.now(UTC) if getattr(state, "clock", None) is None else state.clock()
    try:
        return verify_access_token(
            token,
            keys,
            state.settings.oidc_issuer,
            state.settings.oidc_audience,
            now,
            LEEWAY_SECONDS,
        )
    except InvalidToken as exc:
        raise _unauthenticated(exc.category) from None
    except SigningKeysUnavailable:
        raise AppError(503, DEPENDENCY_UNAVAILABLE, "signing keys unavailable", True) from None


def _now(request: Request) -> datetime:
    clock = getattr(request.app.state, "clock", None)
    return datetime.now(UTC) if clock is None else clock()


def _device_principal(request: Request, *, allow_expired: bool) -> DevicePrincipal:
    token = _bearer_token(request)
    uow = request.app.state.uow_factory()
    principal = authenticate_device(uow, token, _now(request), allow_expired=allow_expired)
    if principal is None:
        raise _unauthenticated("device_credential")
    return principal


def current_device(request: Request) -> DevicePrincipal:
    return _device_principal(request, allow_expired=False)


def current_device_allow_expired(request: Request) -> DevicePrincipal:
    """Only ``rotateDeviceCredential``: an expired ACTIVE credential comes back ``expired=True``."""
    return _device_principal(request, allow_expired=True)

"""Caller resolution: tenant by token issuer, users provisioned just in time."""

from __future__ import annotations

from dataclasses import replace

from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.messages import UNAUTHENTICATED
from nanobim_backend.app.ports import UnitOfWork, UserRecord
from nanobim_backend.domain.capabilities import ORG_ADMIN, ORG_ADMIN_REALM_ROLE

MAX_DISPLAY_NAME = 200
MAX_EMAIL = 320


def _unauthenticated(reason: str) -> AppError:
    return AppError(401, UNAUTHENTICATED, reason, False, headers={"WWW-Authenticate": "Bearer"})


def _profile_text(value: str | None) -> str | None:
    # JSON permits NUL and lone surrogates, but PostgreSQL text cannot store them.
    # Optional profile data must never prevent authentication.
    if value is None or "\u0000" in value:
        return None
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return None
    return value


def display_name_for(principal: Principal) -> str:
    """``name``, else ``preferred_username``, else ``sub``; trimmed, at most 200 characters."""
    for candidate in (principal.name, principal.preferred_username):
        candidate = _profile_text(candidate)
        if candidate is not None and candidate.strip():
            return candidate.strip()[:MAX_DISPLAY_NAME]
    return principal.subject.strip()[:MAX_DISPLAY_NAME]


def email_for(principal: Principal) -> str | None:
    """The email claim if it has a single ``@`` and at most 320 characters, else None."""
    email = _profile_text(principal.email)
    if email is None or len(email) > MAX_EMAIL or email.count("@") != 1:
        return None
    return email


def resolve_caller(uow: UnitOfWork, principal: Principal) -> UserRecord:
    """Return the caller's active user, creating it on first sight. Call inside ``with uow:``.

    The tenant comes only from the token issuer. No membership is created.
    """
    tenant_id = uow.scopes.tenant_by_issuer(principal.issuer)
    if tenant_id is None:
        raise _unauthenticated("unknown issuer")
    name, email = display_name_for(principal), email_for(principal)
    user = uow.scopes.resolve_user(principal.issuer, principal.subject)
    if user is None:
        uow.scopes.provision_user(tenant_id, principal.issuer, principal.subject, name, email)
        user = uow.scopes.resolve_user(principal.issuer, principal.subject)
        if user is None:
            raise _unauthenticated("unknown user")
    if not user.active:
        raise _unauthenticated("inactive user")
    if user.display_name != name or user.email != email:
        uow.scopes.refresh_user_profile(user.user_id, name, email)
        user = replace(user, display_name=name, email=email)
    return user


def org_capabilities(principal: Principal) -> frozenset[str]:
    """Org-scoped capabilities from the token's realm roles; never stored, checked per request."""
    return frozenset({ORG_ADMIN}) if ORG_ADMIN_REALM_ROLE in principal.realm_roles else frozenset()

"""Settings values: public projection and the server-owned effective hash (pure)."""

from __future__ import annotations

import hashlib
import json
import math
import re
import uuid
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime
from decimal import Decimal
from typing import Protocol, TypeGuard
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from nanobim_backend.domain.provider_credentials import parse_ref


def public_values(kind: str, values: Mapping[str, object]) -> list[dict[str, object]]:
    """One ``{key, value, origin}`` per stored key, sorted by key; no inheritance."""
    return [{"key": key, "value": values[key], "origin": kind} for key in sorted(values)]


def effective_hash(values: list[dict[str, object]]) -> str:
    """Lowercase hex sha256 of the canonical JSON of the public ``values`` array."""
    canonical = json.dumps(
        values, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


# --- saveSettings body validation -------------------------------------------------------------

USER = "USER"
TENANT = "TENANT"
PROJECT = "PROJECT"

MAX_ENTRIES = 100
MAX_STRING_LENGTH = 2000

Problem = tuple[str, str]
"""A ``(json pointer, field code)`` pair; never carries the offending value."""

_DENSITIES = frozenset({"COMFORTABLE", "COMPACT"})
_PROVIDER_KINDS = frozenset({"anthropic", "openai", "openai_compatible"})
_TOAST_KEY = re.compile(r"^notify\.toast\.[a-z][a-z0-9_.]{0,63}$")
_ZONE = re.compile(r"^[A-Za-z0-9_+\-]+(/[A-Za-z0-9_+\-]+)*$")
_JWS = re.compile(r"^eyJ[A-Za-z0-9_-]*(\.[A-Za-z0-9_-]*){1,2}$")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def _is_number(value: object) -> TypeGuard[int | float]:
    return isinstance(value, int | float) and not isinstance(value, bool)


def _non_empty_string(value: object) -> str | None:
    if not isinstance(value, str):
        return "type"
    return None if value else "minLength"


def _enum(allowed: frozenset[str]) -> Callable[[object], str | None]:
    def check(value: object) -> str | None:
        if not isinstance(value, str):
            return "type"
        return None if value in allowed else "enum"

    return check


def _boolean(value: object) -> str | None:
    return None if isinstance(value, bool) else "type"


def _timezone(value: object) -> str | None:
    if not isinstance(value, str):
        return "type"
    if not _ZONE.fullmatch(value):
        return "format"
    try:
        ZoneInfo(value)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        return "format"
    return None


MAX_SAFE_INTEGER = 2**53


def _out_of_range(value: object) -> str | None:
    """``maximum``/``minimum`` for an integer beyond 2**53, before any conversion."""
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) > MAX_SAFE_INTEGER:
        return "maximum" if value > 0 else "minimum"
    return None


def _decimal(value: int | float) -> Decimal | None:
    """Exact Decimal of a bounded number; None for a non-finite float."""
    if isinstance(value, float):
        return Decimal(repr(value)) if math.isfinite(value) else None
    return Decimal(value)


def _panel_ratio(value: object) -> str | None:
    if not _is_number(value):
        return "type"
    huge = _out_of_range(value)
    if huge is not None:
        return huge
    number = _decimal(value)
    if number is None:
        return "type"
    if number <= 0:
        return "minimum"
    return "maximum" if number >= 1 else None


def _base_url(value: object) -> str | None:
    if not isinstance(value, str):
        return "type"
    try:
        parts = urlsplit(value)
        parts.port  # noqa: B018  (raises ValueError on a bad port)
    except ValueError:
        return "format"
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        return "format"
    return None


def _monthly_tokens(value: object) -> str | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return "type"
    huge = _out_of_range(value)
    if huge is not None:
        return huge
    return None if value >= 0 else "minimum"


def _monthly_cost(value: object) -> str | None:
    if not _is_number(value):
        return "type"
    huge = _out_of_range(value)
    if huge is not None:
        return huge
    amount = _decimal(value)
    if amount is None:
        return "type"
    if amount < 0:
        return "minimum"
    exponent = amount.as_tuple().exponent
    return "format" if isinstance(exponent, int) and exponent < -2 else None


_USER_KEYS: dict[str, Callable[[object], str | None]] = {
    "ui.density": _enum(_DENSITIES),
    "ui.theme": _non_empty_string,
    "ui.language": _non_empty_string,
    "ui.timezoneDisplay": _timezone,
    "ui.panelRatio": _panel_ratio,
}
_TENANT_KEYS: dict[str, Callable[[object], str | None]] = {
    "provider.kind": _enum(_PROVIDER_KINDS),
    "provider.baseUrl": _base_url,
    "provider.model.default": _non_empty_string,
    "provider.egress.projectDocuments": _boolean,
    "provider.budget.monthlyTokens": _monthly_tokens,
    "provider.budget.monthlyCostUsd": _monthly_cost,
}


def _validator(kind: str, key: str) -> Callable[[object], str | None] | None:
    if kind == USER:
        if _TOAST_KEY.fullmatch(key):
            return _boolean
        return _USER_KEYS.get(key)
    if kind == TENANT:
        return _TENANT_KEYS.get(key)
    return None


def _has_url_userinfo(value: str) -> bool:
    if "://" not in value:
        return False
    try:
        parts = urlsplit(value)
    except ValueError:
        # Fail closed: an unparseable authority such as ``https://u:p@[host`` may still carry
        # credentials.
        return True
    return parts.username is not None or parts.password is not None


def looks_like_secret(value: str) -> bool:
    """True for a control character, JWS, PEM block, bearer token, API key or URL with userinfo."""
    if _CONTROL.search(value):
        return True
    text = value.strip()
    return bool(
        _JWS.fullmatch(text)
        or "-----BEGIN" in value
        or text.lower().startswith(("bearer ", "sk-"))
        or _has_url_userinfo(text)
    )


def validate_save(
    kind: str,
    body_scope: str,
    values: Sequence[Mapping[str, object]],
    credential_refs: Sequence[object],
) -> list[Problem]:
    """All 422 problems of a ``saveSettings`` body for a row of ``kind``; empty when valid."""
    problems: list[Problem] = []
    if body_scope != kind or body_scope == "DEVICE":
        problems.append(("/scope", "invalid"))
    if credential_refs and kind != TENANT:
        problems.append(("/credentialRefs", "invalid"))
    if len(values) > MAX_ENTRIES:
        problems.append(("/values", "maxItems"))
        return problems
    seen: set[object] = set()
    for i, entry in enumerate(values):
        key, value = entry["key"], entry["value"]
        key_path, value_path = f"/values/{i}/key", f"/values/{i}/value"
        if key in seen:
            problems.append((key_path, "invalid"))
        seen.add(key)
        check = _validator(kind, str(key))
        if check is None:
            problems.append((key_path, "additionalProperties"))
        if isinstance(value, str):
            if looks_like_secret(value):
                problems.append((value_path, "invalid"))
                continue
            if len(value) > MAX_STRING_LENGTH:
                problems.append((value_path, "maxLength"))
                continue
        if check is not None and value is not None:
            code = check(value)
            if code is not None:
                problems.append((value_path, code))
    return problems


def merge_values(
    current: Mapping[str, object], changes: Sequence[Mapping[str, object]]
) -> dict[str, object]:
    """Apply ``changes``: a ``None`` value removes the key, anything else overwrites it."""
    merged = dict(current)
    for entry in changes:
        key = str(entry["key"])
        if entry["value"] is None:
            merged.pop(key, None)
        else:
            merged[key] = entry["value"]
    return merged


class CredentialRow(Protocol):
    """The fields of a credential row the ref rules read."""

    @property
    def provider_kind(self) -> str: ...

    @property
    def deleted_at(self) -> datetime | None: ...


def credential_ref_problems(
    refs: Sequence[object],
    parsed_rows: Mapping[uuid.UUID, CredentialRow],
    effective_provider_kind: object,
) -> list[Problem]:
    """422 problems of a TENANT ``credentialRefs`` list; ``parsed_rows`` holds the tenant's rows.

    At most one ref is allowed (duplicates count as two). A ref must parse, name a live row of the
    tenant and match the effective ``provider.kind``; an absent kind is a mismatch.
    """
    problems: list[Problem] = []
    for i, ref in enumerate(refs):
        path = f"/credentialRefs/{i}"
        credential_id = parse_ref(ref)
        row = parsed_rows.get(credential_id) if credential_id is not None else None
        if (
            i > 0
            or row is None
            or row.deleted_at is not None
            or row.provider_kind != effective_provider_kind
        ):
            problems.append((path, "invalid"))
    return problems

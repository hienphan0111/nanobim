"""Project config: the closed key registry, effective resolution and publish validation (pure)."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence

from nanobim_backend.domain.settings import (
    MAX_ENTRIES,
    MAX_STRING_LENGTH,
    Problem,
    looks_like_secret,
)

TENANT_DEFAULT = "TENANT_DEFAULT"
PROJECT_OVERRIDE = "PROJECT_OVERRIDE"

MAX_DECIMALS = 6
_ROUNDING_MODES = frozenset({"HALF_UP", "HALF_EVEN"})


def _decimals(value: object) -> str | None:
    """An integer 0-6; booleans and floats (even ``2.0``) are a type error."""
    if isinstance(value, bool) or not isinstance(value, int):
        return "type"
    if value < 0:
        return "minimum"
    return "maximum" if value > MAX_DECIMALS else None


def _rounding_mode(value: object) -> str | None:
    if not isinstance(value, str):
        return "type"
    return None if value in _ROUNDING_MODES else "enum"


# shortcut: no per-tenant default editing yet, add a TENANT config layer when a tenant admin UI needs it  # noqa: E501
REGISTRY: Mapping[str, tuple[object, Callable[[object], str | None]]] = {
    "rounding.length.decimals": (0, _decimals),
    "rounding.area.decimals": (2, _decimals),
    "rounding.volume.decimals": (3, _decimals),
    "rounding.mode": ("HALF_UP", _rounding_mode),
}


def resolve(overrides: Mapping[str, object]) -> list[dict[str, object]]:
    """One ``{key, value, origin}`` per registry key, sorted by key; unknown overrides dropped."""
    return [
        {
            "key": key,
            "value": overrides[key] if key in overrides else REGISTRY[key][0],
            "origin": PROJECT_OVERRIDE if key in overrides else TENANT_DEFAULT,
        }
        for key in sorted(REGISTRY)
    ]


def overrides_of(values: Sequence[Mapping[str, object]]) -> dict[str, object]:
    """The ``PROJECT_OVERRIDE`` entries of a resolved ``values`` array, as ``key -> value``."""
    return {
        str(entry["key"]): entry["value"] for entry in values if entry["origin"] == PROJECT_OVERRIDE
    }


def validate_publish(values: Sequence[Mapping[str, object]], reason: str) -> list[Problem]:
    """All 422 problems of a ``publishProjectConfig`` body; empty when valid.

    Pointers are relative to the request body. A problem never carries the offending value.
    """
    problems: list[Problem] = []
    if len(reason) > MAX_STRING_LENGTH:
        problems.append(("/reason", "maxLength"))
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
        if "unit" in entry:
            problems.append((f"/values/{i}/unit", "additionalProperties"))
        registered = REGISTRY.get(str(key))
        if registered is None:
            problems.append((key_path, "additionalProperties"))
        if isinstance(value, str):
            if looks_like_secret(value):
                problems.append((value_path, "invalid"))
                continue
            if len(value) > MAX_STRING_LENGTH:
                problems.append((value_path, "maxLength"))
                continue
        if registered is not None and value is not None:
            code = registered[1](value)
            if code is not None:
                problems.append((value_path, code))
    return problems

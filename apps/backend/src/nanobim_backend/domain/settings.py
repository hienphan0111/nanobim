"""Settings values: public projection and the server-owned effective hash (pure)."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping


def public_values(kind: str, values: Mapping[str, object]) -> list[dict[str, object]]:
    """One ``{key, value, origin}`` per stored key, sorted by key; no inheritance."""
    return [{"key": key, "value": values[key], "origin": kind} for key in sorted(values)]


def effective_hash(values: list[dict[str, object]]) -> str:
    """Lowercase hex sha256 of the canonical JSON of the public ``values`` array."""
    canonical = json.dumps(
        values, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

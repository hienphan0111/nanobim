"""Model binding rules: identity kinds, stored state and field limits."""

from __future__ import annotations

IDENTITY_KINDS = ("STANDALONE", "CENTRAL", "CLOUD", "SESSION_ONLY")
SHAREABLE_IDENTITY_KINDS = tuple(k for k in IDENTITY_KINDS if k != "SESSION_ONLY")
MODEL_STATES = ("UNBOUND", "CLOSED", "MATCHED", "MISMATCH", "AMBIGUOUS", "STALE")
STORED_STATE = "CLOSED"

DOCUMENT_KEY_MAX = 512
DISPLAY_NAME_MAX = 255
DISCIPLINE_MAX = 64
Q_MAX = 200


def escape_like(text: str) -> str:
    """Escape ``\\``, ``%`` and ``_`` for a LIKE pattern used with ``ESCAPE '\\'``."""
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")

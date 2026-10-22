"""Object keys for uploaded sources (pure)."""

from __future__ import annotations

import uuid


def object_key_for(tenant_id: uuid.UUID, project_id: uuid.UUID, upload_id: uuid.UUID) -> str:
    """The single place that builds object keys; a file name is never part of a key."""
    return f"t/{tenant_id}/p/{project_id}/u/{upload_id}"

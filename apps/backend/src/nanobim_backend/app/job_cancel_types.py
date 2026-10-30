"""Values shared by the cancel-settle registry and its hooks."""

from __future__ import annotations

import uuid
from dataclasses import dataclass


@dataclass(frozen=True)
class CancelContext:
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    job_id: uuid.UUID
    actor_id: uuid.UUID
    correlation_id: uuid.UUID


@dataclass(frozen=True)
class CancelSettlement:
    """Post-commit work: the object to delete once the cancel has committed."""

    delete_object_key: str | None = None

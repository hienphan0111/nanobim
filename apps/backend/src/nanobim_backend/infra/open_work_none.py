"""``OpenWorkCheck`` for deployments without issue tables: nobody has open work."""

from __future__ import annotations

import uuid

from nanobim_backend.app.ports import OpenWork


class NoOpenWork:
    """Implements ``OpenWorkCheck``; replaced by the real check once issues exist."""

    def open_work(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> OpenWork:
        return OpenWork(0, 0)

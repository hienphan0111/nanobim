"""``OpenWorkCheck`` backed by the issue tables."""

from __future__ import annotations

import uuid

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import OpenWork

_COUNT = text(
    "SELECT count(*) FROM issues WHERE tenant_id = :tenant AND project_id = :project "
    "AND assignee_id = :user AND status <> 'CLOSED'"
)


class SqlOpenWorkCheck:
    """Implements ``OpenWorkCheck``: open issues are the non-CLOSED ones assigned to the user.

    Issues the user created do not count. Approvals do not exist yet, so none are pending.
    """

    def __init__(self, session: Session) -> None:
        self._session = session

    def open_work(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> OpenWork:
        count: int = self._session.execute(
            _COUNT, {"tenant": tenant_id, "project": project_id, "user": user_id}
        ).scalar_one()
        return OpenWork(int(count), 0)

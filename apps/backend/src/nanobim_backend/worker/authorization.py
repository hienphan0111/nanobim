"""Authorization re-check for claimed jobs: the requester must still be an active member."""

from __future__ import annotations

import uuid

from nanobim_backend.app.ports import UnitOfWork
from nanobim_backend.worker.runner import UnitOfWorkFactory


class MembershipAuthorization:
    """``AuthorizationCheck`` backed by current membership and project archive state.

    There is no per-kind capability table yet; until one exists, an active member of a
    non-archived project may run any job kind.
    """

    def __init__(self, uow_factory: UnitOfWorkFactory) -> None:
        self._uow_factory = uow_factory

    def still_allowed(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, actor_id: uuid.UUID, job_kind: str
    ) -> bool:
        uow: UnitOfWork = self._uow_factory()
        with uow:
            membership = uow.scopes.project_membership(tenant_id, project_id, actor_id)
        return membership is not None and membership.active and not membership.project_archived

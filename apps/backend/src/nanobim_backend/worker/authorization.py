"""Authorization re-check for claimed jobs: the requester must still hold the kind's capability."""

from __future__ import annotations

import uuid
from types import MappingProxyType

from nanobim_backend.app.ports import UnitOfWork
from nanobim_backend.domain.capabilities import MEMBER_WRITE, capabilities_for_roles

# job_kind -> capability the requester must still hold. Closed by default: a kind that is not
# listed is denied. Each handler issue adds its own entry.
JOB_CAPABILITIES = MappingProxyType({"source.scan": MEMBER_WRITE})


class CapabilityAuthorization:
    """``AuthorizationCheck`` decided from locked rows inside the claim transaction.

    The project row and the requester's membership row are locked ``FOR SHARE`` through the claim
    ``uow``, so archiving the project or removing the member waits for (or is seen by) the claim.
    """

    def still_allowed(
        self,
        uow: UnitOfWork,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        actor_id: uuid.UUID,
        job_kind: str,
    ) -> bool:
        capability = JOB_CAPABILITIES.get(job_kind)
        if capability is None:
            return False
        membership = uow.scopes.lock_project_membership(tenant_id, project_id, actor_id)
        if membership is None or not membership.active or membership.project_archived:
            return False
        return capability in capabilities_for_roles(membership.roles)

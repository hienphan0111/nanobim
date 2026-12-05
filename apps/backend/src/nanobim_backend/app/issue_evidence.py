"""One validator for the images an issue request points at (evidence, repair, attachments).

The rule is the one ``app/viewpoints.py`` applies to a viewpoint image: the id must be a source
revision of the same project whose upload purpose is ``ISSUE_EVIDENCE`` and which is not
``REJECTED``. An upload that has not been finalized has no revision yet, so it is an unknown id.
Unknown, foreign, wrong-purpose and rejected ids are indistinguishable to the caller.
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence

from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import (
    ISSUE_EVIDENCE_NOT_USABLE,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import UnitOfWork

ISSUE_EVIDENCE = "ISSUE_EVIDENCE"
REJECTED = "REJECTED"
MAX_EVIDENCE = 10


def _refuse(pointer: str, code: str, message: str) -> AppError:
    return AppError(422, VALIDATION_FAILED, message, False, (FieldError(pointer, code, message),))


def check_evidence_list(ids: Sequence[uuid.UUID], pointer: str) -> None:
    """A transition lists at most ``MAX_EVIDENCE`` distinct ids; 422 at the first offender."""
    seen: set[uuid.UUID] = set()
    for index, revision_id in enumerate(ids):
        if index >= MAX_EVIDENCE:
            raise _refuse(f"{pointer}/{index}", "maxItems", "at most 10 evidence ids allowed")
        if revision_id in seen:
            raise _refuse(f"{pointer}/{index}", "uniqueItems", "evidence ids must be distinct")
        seen.add(revision_id)


def require_issue_image(
    uow: UnitOfWork, scope: ProjectScope, revision_id: uuid.UUID, pointer: str
) -> None:
    """Raise 422 ``VALIDATION_FAILED`` at ``pointer`` unless the id is usable issue evidence.

    The revision is taken FOR SHARE so a concurrent scan cannot reject it before the caller
    commits. Call inside the caller's ``with uow:``.
    """
    revision = uow.sources.lock_source_revision_for_share(
        scope.tenant_id, scope.project_id, revision_id
    )
    intent = (
        None
        if revision is None
        else uow.sources.get_intent_of_revision(scope.tenant_id, scope.project_id, revision_id)
    )
    if (
        revision is None
        or intent is None
        or intent.purpose != ISSUE_EVIDENCE
        or revision.state == REJECTED
    ):
        raise _refuse(pointer, "invalid", ISSUE_EVIDENCE_NOT_USABLE)


def require_issue_images(
    uow: UnitOfWork, scope: ProjectScope, ids: Sequence[uuid.UUID], pointer: str
) -> None:
    """Check ``ids`` in array order; the first failing item is reported at ``pointer/<i>``."""
    for index, revision_id in enumerate(ids):
        require_issue_image(uow, scope, revision_id, f"{pointer}/{index}")

"""Issue use cases and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Callable, Collection, Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any
from zoneinfo import ZoneInfo

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.events import append_event
from nanobim_backend.app.issue_csv import export_filename, render_issues_csv
from nanobim_backend.app.issue_evidence import (
    check_evidence_list,
    require_issue_image,
    require_issue_images,
)
from nanobim_backend.app.messages import (
    EXPORT_TOO_LARGE,
    FINDING_ALREADY_LINKED,
    FORBIDDEN,
    ISSUE_CLOSED,
    ISSUE_SOURCE_UNAVAILABLE,
    ISSUE_TRANSITION_INVALID,
    NOT_FOUND,
    PRECONDITION_FAILED_STALE,
    PROJECT_ARCHIVED,
    VALIDATION_FAILED,
)
from nanobim_backend.app.notifications import notify
from nanobim_backend.app.ports import (
    IssueCommentRow,
    IssueCounts,
    IssueEventRow,
    IssueFilters,
    IssueRow,
    UnitOfWork,
)
from nanobim_backend.domain.capabilities import (
    ISSUE_MANAGE,
    ISSUE_VERIFY,
    MEMBER_WRITE,
    capabilities_for_roles,
    effective_capabilities,
)
from nanobim_backend.domain.etag import make_etag, matches
from nanobim_backend.domain.issues import (
    ISSUE_STATUSES,
    CapabilityDenied,
    DualControlViolation,
    IllegalTransition,
    TransitionInvalid,
    allowed_actions,
    decide_transition,
)

MAX_COMMENT_ATTACHMENTS = 20
SEVERITIES = ("LOW", "MEDIUM", "HIGH", "CRITICAL")
SOURCE_KINDS = ("MODEL", "DOCUMENT", "GENERAL")
_EDITABLE_FIELDS = ("title", "description", "severity", "dueDate")
_TRANSITION_KINDS = {
    "TRIAGE": "TRIAGED",
    "START": "STARTED",
    "SUBMIT": "SUBMITTED",
    "VERIFY_CLOSE": "CLOSED",
    "REOPEN": "REOPENED",
    "REASSIGN": "REASSIGNED",
}


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def to_public_issue(
    row: IssueRow,
    actor_id: uuid.UUID,
    capabilities: Collection[str],
    project_archived: bool = False,
) -> dict[str, object]:
    """Project a row to exactly the ``issue.json`` properties; NULL optional ids are omitted."""
    source: dict[str, object] = {"kind": row.source_kind}
    if row.source_snapshot_id is not None:
        source["snapshotId"] = str(row.source_snapshot_id)
    if row.source_binding_id is not None:
        source["bindingId"] = str(row.source_binding_id)
    if row.source_document_revision_id is not None:
        source["documentRevisionId"] = str(row.source_document_revision_id)
    if row.source_page_index is not None:
        source["pageIndex"] = row.source_page_index
    public: dict[str, object] = {
        "id": str(row.id),
        "projectId": str(row.project_id),
        "revision": row.revision,
        "status": row.status,
        "title": row.title,
        "assigneeId": str(row.assignee_id),
        "description": row.description,
        "severity": row.severity,
        "dueDate": None if row.due_date is None else row.due_date.isoformat(),
        "createdBy": None if row.created_by is None else str(row.created_by),
        "findingId": None if row.finding_id is None else str(row.finding_id),
        "source": source,
        "createdAt": _iso(row.created_at),
        "updatedAt": _iso(row.updated_at),
        "code": f"ISS-{row.number}",
        "allowedActions": list(
            allowed_actions(row.status, capabilities, actor_id == row.assignee_id, project_archived)
        ),
        "attachmentRevisionIds": [str(i) for i in row.attachment_revision_ids],
    }
    if row.viewpoint_id is not None:
        public["viewpointId"] = str(row.viewpoint_id)
    return public


def to_public_comment(row: IssueCommentRow) -> dict[str, object]:
    """Project a row to exactly the ``issue-comment.json`` properties."""
    return {
        "id": str(row.id),
        "issueId": str(row.issue_id),
        "authorId": str(row.author_id),
        "text": row.text,
        "attachmentRevisionIds": [str(i) for i in row.attachment_revision_ids],
        "createdAt": _iso(row.created_at),
    }


def _invalid(path: str, code: str, message: str) -> AppError:
    return AppError(422, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def _unavailable(path: str, message: str) -> AppError:
    return AppError(
        422,
        ISSUE_SOURCE_UNAVAILABLE,
        "source is not available",
        False,
        (FieldError(path, "invalid", message),),
    )


def build_filters(
    q: str | None,
    status: str | None,
    discipline: str | None,
    assignee_id: uuid.UUID | None,
    severity: str | None,
    source_revision_id: uuid.UUID | None,
    overdue: bool | None,
    created_by: uuid.UUID | None = None,
    awaiting_my_review: bool = False,
    source_kind: str | None = None,
    open_: bool | None = None,
) -> IssueFilters:
    """Validate list filters; a ``status`` outside the enum or any ``discipline`` is 422."""
    if discipline:
        raise _invalid("/query/discipline", "invalid", "issues have no discipline")
    if status and status not in ISSUE_STATUSES:
        raise _invalid("/query/status", "enum", "status is not an issue status")
    return IssueFilters(
        q or None,
        status or None,
        assignee_id,
        severity,
        source_revision_id,
        overdue,
        created_by,
        awaiting_my_review,
        source_kind,
        open_,
    )


def filter_hash(filters: IssueFilters) -> str:
    canonical = json.dumps(
        [
            filters.q,
            filters.status,
            None if filters.assignee_id is None else str(filters.assignee_id),
            filters.severity,
            None if filters.source_revision_id is None else str(filters.source_revision_id),
            filters.overdue,
            None if filters.created_by is None else str(filters.created_by),
            filters.awaiting_my_review,
            filters.source_kind,
            filters.open,
        ],
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode()).hexdigest()


@dataclass(frozen=True)
class IssuePage:
    rows: list[IssueRow]
    next_position: tuple[datetime, uuid.UUID] | None


def list_issues(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    filters: IssueFilters,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
    now: datetime,
    caller_id: uuid.UUID,
    can_verify: bool,
) -> IssuePage:
    with uow:
        rows = uow.issues.list(
            tenant_id, project_id, filters, after, limit + 1, now, caller_id, can_verify
        )
    if len(rows) <= limit:
        return IssuePage(rows, None)
    page = rows[:limit]
    return IssuePage(page, (page[-1].created_at, page[-1].id))


def get_issue_counts(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    now: datetime,
    caller_id: uuid.UUID,
    can_verify: bool,
    filters: IssueFilters | None = None,
) -> dict[str, object]:
    """Counts; ``filters`` (sourceKind/open) narrow every count."""
    with uow:
        counts: IssueCounts = uow.issues.counts(
            tenant_id, project_id, now, caller_id, can_verify, filters
        )
    return {
        "open": counts.open,
        "assignedToMe": counts.assigned_to_me,
        "awaitingMyReview": counts.awaiting_my_review,
        "overdue": counts.overdue,
        "asOf": _iso(now),
    }


EXPORT_LIMIT = 5000


@dataclass(frozen=True)
class IssueExport:
    body: bytes
    filename: str


def export_issues(
    uow: UnitOfWork,
    scope: ProjectScope,
    filters: IssueFilters,
    now: datetime,
    can_verify: bool,
    correlation_id: uuid.UUID | str,
) -> IssueExport:
    """CSV of every matching issue; over ``EXPORT_LIMIT`` rows is 422 before any byte is built.

    Writes an audit row (row count only) in the same transaction, even though the call is a GET.
    """
    with uow:
        project = uow.projects.get(scope.tenant_id, scope.project_id)
        if project is None:
            raise AppError(404, NOT_FOUND, "project not found", False)
        rows = uow.issues.export(
            scope.tenant_id,
            scope.project_id,
            filters,
            EXPORT_LIMIT + 1,
            now,
            scope.user_id,
            can_verify,
        )
        if len(rows) > EXPORT_LIMIT:
            raise AppError(
                422,
                EXPORT_TOO_LARGE,
                "too many issues to export",
                False,
                details={"limit": EXPORT_LIMIT},
            )
        tz = ZoneInfo(project.timezone)
        record_audit(
            uow,
            scope_or_ids=scope,
            action="exportIssues",
            entity_id=scope.project_id,
            entity_revision=project.revision,
            correlation_id=correlation_id,
            reason=f"rows: {len(rows)}",
        )
    local_now = now.astimezone(tz)
    return IssueExport(render_issues_csv(rows, tz), export_filename(project.code, local_now))


def get_issue(
    uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID, issue_id: uuid.UUID
) -> IssueRow:
    with uow:
        row = uow.issues.get(tenant_id, project_id, issue_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "issue not found", False)
    return row


def list_issue_activity(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    issue_id: uuid.UUID,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
) -> tuple[list[IssueEventRow], tuple[datetime, uuid.UUID] | None]:
    """One page of the issue timeline, oldest first; 404 exactly like ``get_issue``."""
    with uow:
        if uow.issues.get(tenant_id, project_id, issue_id) is None:
            raise AppError(404, NOT_FOUND, "issue not found", False)
        rows = uow.issue_events.page(tenant_id, project_id, issue_id, after, limit + 1)
    if len(rows) <= limit:
        return rows, None
    page = rows[:limit]
    return page, (page[-1].at, page[-1].id)


def to_public_activity(row: IssueEventRow) -> dict[str, object]:
    """Project a row to exactly the ``issue-activity.json`` properties."""

    def opt(value: uuid.UUID | None) -> str | None:
        return None if value is None else str(value)

    return {
        "id": str(row.id),
        "issueId": str(row.issue_id),
        "at": _iso(row.at),
        "actorId": opt(row.actor_id),
        "kind": row.kind,
        "note": row.note,
        "fromStatus": row.from_status,
        "toStatus": row.to_status,
        "previousAssigneeId": opt(row.previous_assignee_id),
        "newAssigneeId": opt(row.new_assignee_id),
        "changedFields": list(row.changed_fields),
        "evidenceRevisionIds": [str(i) for i in row.evidence_revision_ids],
        "repairRevisionId": opt(row.repair_revision_id),
    }


def _lock_caller(uow: UnitOfWork, scope: ProjectScope) -> frozenset[str]:
    """Lock the project, then decide the caller's membership and the archive state from the
    locked state and return the caller's capabilities. The route's earlier authorization may
    be stale by now, and the lock keeps a concurrent archive or member removal from
    committing past this check (a removal's open-work check then sees the new issue).
    """
    row = uow.projects.lock(scope.tenant_id, scope.project_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    membership = uow.scopes.lock_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id):
        raise AppError(404, NOT_FOUND, "project not found", False)
    if row.archived_at is not None:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    return effective_capabilities(membership.roles, membership.granted)


def _lock_for_issue_manage(uow: UnitOfWork, scope: ProjectScope) -> None:
    if ISSUE_MANAGE not in _lock_caller(uow, scope):
        raise AppError(403, FORBIDDEN, "capability denied", False)


def _assignee_eligible(uow: UnitOfWork, scope: ProjectScope, user_id: uuid.UUID) -> bool:
    """An active tenant user with an active membership whose roles grant ``member.write``."""
    membership = uow.scopes.lock_membership(scope.tenant_id, scope.project_id, user_id)
    if (
        membership is None
        or not membership.active
        or MEMBER_WRITE not in capabilities_for_roles(membership.roles)
    ):
        return False
    return uow.scopes.lock_active_user(scope.tenant_id, user_id)


_TRANSITION_NOTICES = {"VERIFY_CLOSE": "issue.closed", "REOPEN": "issue.reopened"}


def _notify_issue(
    uow: UnitOfWork,
    scope: ProjectScope,
    issue: IssueRow,
    event_id: uuid.UUID,
    type: str,
    recipients: Iterable[uuid.UUID | None],
) -> None:
    """Notify each distinct active project member in ``recipients`` except the actor.

    Carries the issue code and the title as of now (after the mutation).
    """
    active = uow.notifications.active_member_roles(scope.tenant_id, scope.project_id)
    for recipient in dict.fromkeys(r for r in recipients if r is not None):
        if recipient == scope.user_id or recipient not in active:
            continue
        notify(
            uow,
            tenant_id=scope.tenant_id,
            recipient_id=recipient,
            project_id=scope.project_id,
            event_id=event_id,
            type=type,
            issue_id=issue.id,
            issue_code=f"ISS-{issue.number}",
            issue_title=issue.title,
        )


def _awaiting_reviewers(uow: UnitOfWork, scope: ProjectScope, issue: IssueRow) -> list[uuid.UUID]:
    """Active members for whom ``issue`` now matches the ``awaitingMyReview`` predicate."""
    roles = uow.notifications.active_member_roles(scope.tenant_id, scope.project_id)
    # Without issue.verify the predicate is FALSE; skip the query rather than run it per member.
    return [
        user_id
        for user_id, user_roles in roles.items()
        if ISSUE_VERIFY in capabilities_for_roles(user_roles)
        and uow.notifications.awaiting_review(scope.tenant_id, issue.id, user_id, True)
    ]


def _create_audit_reason(
    viewpoint_id: uuid.UUID | None,
    finding_id: uuid.UUID | None,
    duplicate_reason: object,
    duplicate_of: uuid.UUID | None,
) -> str | None:
    parts = []
    if viewpoint_id is not None:
        parts.append(f"viewpointId={viewpoint_id}")
    if finding_id is not None:
        parts.append(f"findingId={finding_id}")
    if duplicate_reason is not None:
        parts.append(f"duplicateReason={duplicate_reason}")
    if duplicate_of is not None:
        parts.append(f"duplicateOf={duplicate_of}")
    return "; ".join(parts) or None


def create_issue(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> IssueRow:
    """Create an ``OPEN`` GENERAL or MODEL issue with its events, assignee notification and audit.

    Call inside the caller's ``with uow:``; any exception rolls everything back. ``body`` is
    already schema-valid. DOCUMENT sources and MODEL document fields are 422 until they can be
    verified; a MODEL source needs a project binding and a viewpoint of that binding. A
    ``findingId`` (a non-NOT_EVALUATED finding of this project) needs a MODEL source on the
    finding's snapshot and binding, makes the viewpoint optional, and is 409
    ``FINDING_ALREADY_LINKED`` while a non-CLOSED issue shares its fingerprint unless
    ``duplicateReason`` is given; the fingerprint check runs under the project lock.
    A GENERAL source's other source fields are ignored, as before.
    Self-assignment appends ``issue.assigned`` but creates no notification.
    """
    source = body["source"]
    kind = str(source["kind"])
    if kind == "DOCUMENT":
        raise _unavailable("/body/source/kind", "only GENERAL and MODEL sources are supported")
    raw_finding = body.get("findingId")
    finding_id = None if raw_finding is None else uuid.UUID(str(raw_finding))
    duplicate_reason = body.get("duplicateReason")
    if duplicate_reason is not None and finding_id is None:
        raise _invalid("/body/duplicateReason", "invalid", "duplicateReason needs a findingId")
    raw_viewpoint = body.get("viewpointId")
    viewpoint_id = None if raw_viewpoint is None else uuid.UUID(str(raw_viewpoint))
    binding_id: uuid.UUID | None = None
    if kind == "MODEL":
        unverifiable = ["documentRevisionId", "pageIndex"]
        if finding_id is None:
            unverifiable.insert(0, "snapshotId")
        for field in unverifiable:
            if source.get(field) is not None:
                raise _unavailable(f"/body/source/{field}", f"{field} cannot be verified yet")
        if source.get("bindingId") is None:
            raise _invalid("/body/source/bindingId", "required", "a MODEL source needs a binding")
        binding_id = uuid.UUID(str(source["bindingId"]))
        if viewpoint_id is None and finding_id is None:
            raise _invalid("/body/viewpointId", "required", "a review source needs a viewpoint")
    _lock_for_issue_manage(uow, scope)
    fingerprint: str | None = None
    snapshot_id: uuid.UUID | None = None
    duplicate_of: uuid.UUID | None = None
    if finding_id is not None:
        context = uow.check_runs.get_finding_by_id(scope.tenant_id, scope.project_id, finding_id)
        if context is None or context.finding.status == "NOT_EVALUATED":
            raise _unavailable("/body/findingId", "finding is not available for an issue")
        if kind != "MODEL":
            raise _unavailable("/body/source/kind", "a finding issue needs a MODEL source")
        if source.get("snapshotId") is not None and (
            uuid.UUID(str(source["snapshotId"])) != context.snapshot_id
        ):
            raise _unavailable("/body/source/snapshotId", "snapshot is not the finding's")
        if binding_id != context.binding_id:
            raise _unavailable("/body/source/bindingId", "binding is not the finding's")
        fingerprint = context.finding.fingerprint
        snapshot_id = context.snapshot_id
        existing = uow.issues.find_open_by_fingerprint(
            scope.tenant_id, scope.project_id, fingerprint
        )
        if existing is not None:
            if duplicate_reason is None:
                raise AppError(
                    409,
                    FINDING_ALREADY_LINKED,
                    "finding already has an open issue",
                    False,
                    details={"issueId": str(existing.id)},
                )
            duplicate_of = existing.id
    if binding_id is not None and (
        uow.model_bindings.get(scope.tenant_id, scope.project_id, binding_id) is None
    ):
        raise _unavailable("/body/source/bindingId", "binding is not a binding of this project")
    if viewpoint_id is not None:
        viewpoint = uow.viewpoints.get(scope.tenant_id, scope.project_id, viewpoint_id)
        # shortcut: binding equality stands in for revision checks; compare snapshot/document
        # version when server snapshots exist.
        if viewpoint is None or (binding_id is not None and viewpoint.binding_id != binding_id):
            raise _unavailable("/body/viewpointId", "viewpoint is not available for this source")
    attachments = [uuid.UUID(str(i)) for i in body.get("attachmentRevisionIds", [])]
    require_issue_images(uow, scope, attachments, "/body/attachmentRevisionIds")
    assignee_id = uuid.UUID(str(body["assigneeId"]))
    if not _assignee_eligible(uow, scope, assignee_id):
        raise _invalid(
            "/body/assigneeId", "invalid", "assignee must be an active member who can be assigned"
        )
    due = body.get("dueDate")
    row = uow.issues.insert(
        uuid.uuid4(),
        scope.tenant_id,
        scope.project_id,
        title=str(body["title"]),
        description=str(body["description"]),
        severity=str(body["severity"]),
        assignee_id=assignee_id,
        created_by=scope.user_id,
        due_date=None if due is None else date.fromisoformat(str(due)),
        source_kind=kind,
        source_binding_id=binding_id,
        viewpoint_id=viewpoint_id,
        finding_fingerprint=fingerprint,
        finding_id=finding_id,
        source_snapshot_id=snapshot_id,
        attachment_revision_ids=attachments,
    )
    uow.issue_events.append(
        scope.tenant_id,
        scope.project_id,
        row.id,
        actor_id=scope.user_id,
        kind="CREATED",
        to_status=row.status,
        new_assignee_id=assignee_id,
    )
    payload: dict[str, Any] = {"issueId": str(row.id)}
    append_event(
        uow,
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        type="issue.created",
        aggregate_id=row.id,
        aggregate_revision=row.revision,
        correlation_id=correlation_id,
        causation_id=None,
        payload={**payload, "status": row.status},
    )
    assigned_id = append_event(
        uow,
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        type="issue.assigned",
        aggregate_id=row.id,
        aggregate_revision=row.revision,
        correlation_id=correlation_id,
        causation_id=None,
        payload=payload,
    )
    if assignee_id != scope.user_id:
        notify(
            uow,
            tenant_id=scope.tenant_id,
            recipient_id=assignee_id,
            project_id=scope.project_id,
            event_id=assigned_id,
            type="issue.assigned",
            issue_id=row.id,
            issue_code=f"ISS-{row.number}",
            issue_title=row.title,
        )
    record_audit(
        uow,
        scope_or_ids=scope,
        action="createIssue",
        entity_id=row.id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
        reason=_create_audit_reason(viewpoint_id, finding_id, duplicate_reason, duplicate_of),
    )
    return row


def transition_issue(
    uow: UnitOfWork,
    scope: ProjectScope,
    issue_id: uuid.UUID,
    if_match: str,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> IssueRow:
    """Apply one lifecycle action with server authority; call inside the caller's ``with uow:``.

    Order: caller and archive state under the project lock, issue lock (404), ``If-Match``
    (409 stale), then the domain decision (409 illegal, 403, 422). Any exception rolls
    everything back. ``body`` is already schema-valid.
    """
    capabilities = _lock_caller(uow, scope)
    row = uow.issues.lock_for_update(scope.tenant_id, scope.project_id, issue_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "issue not found", False)
    if not matches(if_match, make_etag("issue", str(row.id), row.revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": row.revision},
        )
    action = str(body["action"])
    note = str(body["note"])
    raw_new = body.get("newAssigneeId")
    new_assignee = None if raw_new is None else uuid.UUID(str(raw_new))
    eligible = new_assignee is not None and _assignee_eligible(uow, scope, new_assignee)
    raw_repair = body.get("repairRevisionId")
    repair = None if raw_repair is None else uuid.UUID(str(raw_repair))
    evidence = [uuid.UUID(str(i)) for i in body["evidenceRevisionIds"]]
    try:
        decision = decide_transition(
            status=row.status,
            action=action,
            actor_id=scope.user_id,
            actor_capabilities=capabilities,
            assignee_id=row.assignee_id,
            new_assignee_id=new_assignee,
            new_assignee_eligible=eligible,
            note=note,
            evidence_revision_ids=evidence,
            repair_revision_id=repair,
        )
    except IllegalTransition:
        raise AppError(
            409,
            ISSUE_TRANSITION_INVALID,
            "transition is not allowed from the current status",
            False,
            details={"from": row.status, "action": action},
        ) from None
    except (CapabilityDenied, DualControlViolation):
        raise AppError(403, FORBIDDEN, "capability denied", False) from None
    except TransitionInvalid as exc:
        code = "required" if exc.code == "required" else "invalid"
        raise _invalid(f"/body/{exc.field}", code, f"{exc.field} is {exc.code}") from None
    check_evidence_list(evidence, "/body/evidenceRevisionIds")
    require_issue_images(uow, scope, evidence, "/body/evidenceRevisionIds")
    if repair is not None:
        require_issue_image(uow, scope, repair, "/body/repairRevisionId")
    previous = row.assignee_id
    changed = decision.new_assignee_id is not None and decision.new_assignee_id != previous
    new_row = uow.issues.apply_transition(
        scope.tenant_id,
        scope.project_id,
        issue_id,
        status=decision.to_status,
        assignee_id=decision.new_assignee_id if changed else None,
    )
    uow.issue_events.append(
        scope.tenant_id,
        scope.project_id,
        issue_id,
        actor_id=scope.user_id,
        kind=_TRANSITION_KINDS[action],
        note=note,
        from_status=row.status,
        to_status=new_row.status,
        previous_assignee_id=previous if changed else None,
        new_assignee_id=new_row.assignee_id if changed else None,
        evidence_revision_ids=evidence,
        repair_revision_id=repair,
    )
    common: dict[str, Any] = {
        "tenant_id": scope.tenant_id,
        "project_id": scope.project_id,
        "aggregate_id": new_row.id,
        "aggregate_revision": new_row.revision,
        "correlation_id": correlation_id,
        "causation_id": None,
    }
    transitioned_id = append_event(
        uow,
        type="issue.transitioned",
        payload={"issueId": str(new_row.id), "status": new_row.status},
        **common,
    )
    # The envelope enum has no submit/close/reopen type, so these share the transition event.
    if action == "SUBMIT":
        _notify_issue(
            uow,
            scope,
            new_row,
            transitioned_id,
            "issue.submitted",
            _awaiting_reviewers(uow, scope, new_row),
        )
    elif action in _TRANSITION_NOTICES:
        _notify_issue(
            uow,
            scope,
            new_row,
            transitioned_id,
            _TRANSITION_NOTICES[action],
            (new_row.assignee_id, new_row.created_by),
        )
    if changed:
        assigned_id = append_event(
            uow, type="issue.assigned", payload={"issueId": str(new_row.id)}, **common
        )
        for recipient, notice in (
            (new_row.assignee_id, "issue.assigned"),
            (previous, "issue.unassigned"),
        ):
            if recipient != scope.user_id:
                notify(
                    uow,
                    tenant_id=scope.tenant_id,
                    recipient_id=recipient,
                    project_id=scope.project_id,
                    event_id=assigned_id,
                    type=notice,
                    issue_id=new_row.id,
                    issue_code=f"ISS-{new_row.number}",
                    issue_title=new_row.title,
                )
    record_audit(
        uow,
        scope_or_ids=scope,
        action=f"transitionIssue:{action}",
        entity_id=new_row.id,
        entity_revision=new_row.revision,
        correlation_id=correlation_id,
        reason=note,
    )
    return new_row


def add_issue_comment(
    uow: UnitOfWork,
    scope: ProjectScope,
    issue_id: uuid.UUID,
    if_match: str,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> tuple[IssueCommentRow, IssueRow]:
    """Append an immutable comment; call inside the caller's ``with uow:``.

    The comment does not bump the issue revision, so ``If-Match`` must equal the issue's
    current ETag and the same ETag stays valid for further comments. Attachment ids are
    deduplicated in order and must each be usable issue evidence of this project. The text is
    never audited.
    ``body`` is already schema-valid. Returns the comment and the (unchanged) issue.
    """
    if len(body["attachmentRevisionIds"]) > MAX_COMMENT_ATTACHMENTS:
        raise AppError(
            422,
            VALIDATION_FAILED,
            "too many attachments",
            False,
            (
                FieldError(
                    "/body/attachmentRevisionIds", "maxItems", "at most 20 attachments allowed"
                ),
            ),
        )
    attachments = list(dict.fromkeys(uuid.UUID(str(i)) for i in body["attachmentRevisionIds"]))
    if MEMBER_WRITE not in _lock_caller(uow, scope):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    issue = uow.issues.lock_for_share(scope.tenant_id, scope.project_id, issue_id)
    if issue is None:
        raise AppError(404, NOT_FOUND, "issue not found", False)
    if not matches(if_match, make_etag("issue", str(issue.id), issue.revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": issue.revision},
        )
    require_issue_images(uow, scope, attachments, "/body/attachmentRevisionIds")
    comment = uow.issues.insert_comment(
        uuid.uuid4(),
        scope.tenant_id,
        scope.project_id,
        issue_id,
        author_id=scope.user_id,
        text=str(body["text"]),
        attachment_revision_ids=attachments,
    )
    uow.issue_events.append(
        scope.tenant_id,
        scope.project_id,
        issue_id,
        actor_id=scope.user_id,
        kind="COMMENTED",
        note=comment.text,
        evidence_revision_ids=attachments,
    )
    # Comments have no event row; the comment id is the unique event key per recipient.
    _notify_issue(
        uow, scope, issue, comment.id, "issue.commented", (issue.assignee_id, issue.created_by)
    )
    record_audit(
        uow,
        scope_or_ids=scope,
        action="addIssueComment",
        entity_id=comment.id,
        entity_revision=1,
        correlation_id=correlation_id,
    )
    return comment, issue


def update_issue(
    uow: UnitOfWork,
    scope: ProjectScope,
    issue_id: uuid.UUID,
    if_match: str,
    body: Any,
    correlation_id: uuid.UUID | str,
    now: datetime,
    validate: Callable[[Any], list[FieldError]],
) -> IssueRow:
    """Edit title/description/severity/dueDate; call inside the caller's ``with uow:``.

    Order: caller and archive state under the project lock, issue lock (404), ``If-Match``
    (409 stale), ``issue.manage`` (403), CLOSED (409), body validation (422), then a no-op
    check (returns the stored row untouched) and finally the update with its audit. Status,
    assignee and events are never touched. The audit ``reason`` lists field names only.
    ``validate`` returns the schema errors for the body (paths relative to the body).
    """
    capabilities = _lock_caller(uow, scope)
    row = uow.issues.lock_for_update(scope.tenant_id, scope.project_id, issue_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "issue not found", False)
    if not matches(if_match, make_etag("issue", str(row.id), row.revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": row.revision},
        )
    if ISSUE_MANAGE not in capabilities:
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if row.status == "CLOSED":
        raise AppError(409, ISSUE_CLOSED, "issue is closed", False)
    candidate = body
    if isinstance(body, dict) and isinstance(body.get("title"), str):
        candidate = {**body, "title": body["title"].strip()}
    errors = validate(candidate)
    if errors:
        raise AppError(
            422,
            VALIDATION_FAILED,
            "invalid request body",
            False,
            tuple(FieldError(f"/body{e.path}", e.code, e.message) for e in errors),
        )
    stored: dict[str, object] = {
        "title": row.title,
        "description": row.description,
        "severity": row.severity,
        "dueDate": row.due_date,
    }
    changes: dict[str, object] = {}
    for name, raw in candidate.items():
        value = date.fromisoformat(raw) if name == "dueDate" and raw is not None else raw
        if value != stored[name]:
            changes[name] = value
    if not changes:
        return row
    new_row = uow.issues.apply_update(scope.tenant_id, scope.project_id, issue_id, changes, now)
    uow.issue_events.append(
        scope.tenant_id,
        scope.project_id,
        issue_id,
        actor_id=scope.user_id,
        kind="EDITED",
        changed_fields=[f for f in _EDITABLE_FIELDS if f in changes],
    )
    record_audit(
        uow,
        scope_or_ids=scope,
        action="updateIssue",
        entity_id=new_row.id,
        entity_revision=new_row.revision,
        correlation_id=correlation_id,
        reason="fields: " + ", ".join(sorted(changes)),
    )
    return new_row

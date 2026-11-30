"""Check use case: ``startCheck`` accepts a ``check.run`` job for a stored model snapshot.

Lock order PY-9 (see ``app/model_snapshots.py``): **project FOR SHARE (``projects.lock_shared``)
-> binding FOR SHARE -> snapshot FOR SHARE -> caller membership (``scopes.lock_membership``,
which does not relock the project) -> caller user (``scopes.lock_active_user``) -> job and run
inserts**. Never take FOR UPDATE on the project. Snapshot refusals are held until the caller is
authorised, so a non-member learns nothing about snapshots. Audit carries ids and hashes only,
never element values.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.jobs import accept_job_in_uow
from nanobim_backend.app.messages import (
    CHECK_SNAPSHOT_STALE,
    FORBIDDEN,
    NOT_FOUND,
    PROJECT_ARCHIVED,
    VALIDATION_FAILED,
    message_for,
)
from nanobim_backend.app.model_snapshots import RECEIVING
from nanobim_backend.app.ports import (
    CheckFindingRow,
    CheckRunRow,
    CheckRunWithState,
    FindingIssueLink,
    UnitOfWork,
)
from nanobim_backend.domain.capabilities import MODEL_READ, effective_capabilities
from nanobim_backend.domain.jobs import JobSpec, RetryClass

CHECK_JOB_SPEC = JobSpec("check.run", RetryClass.IDEMPOTENT_READ, max_attempts=3)
AUDIT_CHECK_RUN_STARTED = "check_run.started"


def _invalid(path: str, message: str) -> AppError:
    return AppError(422, VALIDATION_FAILED, message, False, (FieldError(path, "invalid", message),))


def _uuid(raw: object) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(raw))
    except ValueError:
        return None


def start_check(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> uuid.UUID:
    """Accept a ``check.run`` job and insert its ``check_runs`` row (id = job id).

    Call inside the caller's ``with uow:``; any exception rolls everything back. ``body`` is
    already schema-valid; the P3 rules (MODEL only, snapshot, scope hash, ruleset) are decided
    here under the locks. Returns the job id.
    """
    refusal: AppError | None = None
    if body["kind"] != "MODEL":
        refusal = _invalid("/body/kind", "only MODEL checks are supported")
    for name in ("documentRevisionId", "basisVersionId"):
        if refusal is None and name in body:
            refusal = _invalid(f"/body/{name}", f"{name} is not supported for MODEL checks")
    snapshot_id = _uuid(body["snapshotId"]) if "snapshotId" in body else None
    if refusal is None and "snapshotId" not in body:
        refusal = _invalid("/body/snapshotId", "snapshotId is required")
    if refusal is None and snapshot_id is None:
        refusal = _invalid("/body/snapshotId", "snapshotId is not a model snapshot of this project")

    if uow.projects.lock_shared(scope.tenant_id, scope.project_id) is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    snapshot = None
    if refusal is None and snapshot_id is not None:
        probe = uow.model_snapshots.get(scope.tenant_id, scope.project_id, snapshot_id)
        if (
            probe is not None
            and uow.model_bindings.get(scope.tenant_id, scope.project_id, probe.binding_id)
            is not None
        ):
            snapshot = uow.model_snapshots.lock_shared(scope.tenant_id, scope.project_id, probe.id)
        if snapshot is None:
            refusal = _invalid(
                "/body/snapshotId", "snapshotId is not a model snapshot of this project"
            )

    membership = uow.scopes.lock_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id):
        raise AppError(404, NOT_FOUND, "project not found", False)
    if membership.project_archived:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    if MODEL_READ not in effective_capabilities(membership.roles, membership.granted):
        raise AppError(403, FORBIDDEN, "capability denied", False)

    if refusal is not None:
        raise refusal
    if snapshot is None:
        raise AssertionError("snapshot is resolved when nothing was refused")
    if snapshot.state == RECEIVING:
        raise AppError(409, CHECK_SNAPSHOT_STALE, message_for(CHECK_SNAPSHOT_STALE), False)
    check_scope: Mapping[str, Any] = body["scope"]
    if check_scope["scopeHash"] != snapshot.scope_hash:
        raise _invalid("/body/scope/scopeHash", "scopeHash does not match the snapshot")
    ruleset_id = _uuid(body["rulesetVersionId"])
    if ruleset_id is None or uow.ruleset_versions.get(ruleset_id) is None:
        raise _invalid("/body/rulesetVersionId", "rulesetVersionId is unknown")

    job_id = uuid.uuid4()
    accept_job_in_uow(
        uow,
        scope.tenant_id,
        scope.project_id,
        scope.user_id,
        CHECK_JOB_SPEC,
        uuid.UUID(str(correlation_id)),
        {"runId": str(job_id)},
        job_id=job_id,
    )
    uow.check_runs.insert_run(
        CheckRunRow(
            tenant_id=scope.tenant_id,
            project_id=scope.project_id,
            id=job_id,
            snapshot_id=snapshot.id,
            ruleset_version_id=ruleset_id,
            scope_hash=snapshot.scope_hash,
            coverage=None,
            rule_summaries=None,
            finding_count=None,
            created_at=datetime.now(UTC),
            created_by=scope.user_id,
            completed_at=None,
        )
    )
    record_audit(
        uow,
        scope_or_ids=scope,
        action=AUDIT_CHECK_RUN_STARTED,
        entity_id=job_id,
        entity_revision=1,
        correlation_id=correlation_id,
        reason=(
            f"snapshotId={snapshot.id} rulesetVersionId={ruleset_id} "
            f"scopeHash={snapshot.scope_hash}"
        ),
    )
    return job_id


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def to_public_check_run(item: CheckRunWithState) -> dict[str, Any]:
    """Project a run joined with its job state to exactly the ``check-run.json`` properties."""
    run = item.run
    return {
        "id": str(run.id),
        "snapshotId": str(run.snapshot_id),
        "rulesetVersionId": str(run.ruleset_version_id),
        "scopeHash": run.scope_hash,
        "state": item.state,
        "createdAt": _iso(run.created_at),
        "createdBy": str(run.created_by),
        "completedAt": None if run.completed_at is None else _iso(run.completed_at),
        "coverage": run.coverage,
        "ruleSummaries": run.rule_summaries,
        "findingCount": run.finding_count,
    }


def to_public_finding(
    row: CheckFindingRow, snapshot_id: uuid.UUID, link: FindingIssueLink | None = None
) -> dict[str, Any]:
    """Project a stored model-check finding to ``finding.json`` (no evidence)."""
    public: dict[str, Any] = {
        "id": str(row.id),
        "runId": str(row.run_id),
        "ruleVersionId": str(row.rule_version_id),
        "status": row.status,
        "severity": row.severity,
        "snapshotId": str(snapshot_id),
        "elementUniqueId": row.element_unique_id,
        "actual": row.actual,
        "expected": row.expected,
        "evidenceRevisionIds": [],
        "issueId": None if link is None else str(link.issue_id),
        "issueStatus": None if link is None else link.status,
        "ruleId": row.rule_id,
        "ruleVersion": row.rule_version,
        "documentKey": row.document_key,
        "relatedUniqueIds": row.related_unique_ids,
    }
    if row.reason is not None:
        public["reason"] = row.reason
    return public


def get_check_run(
    uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID, run_id: uuid.UUID
) -> CheckRunWithState:
    with uow:
        item = uow.check_runs.get_run(tenant_id, project_id, run_id)
    if item is None:
        raise AppError(404, NOT_FOUND, "check run not found", False)
    return item


@dataclass(frozen=True)
class CheckRunPage:
    items: list[CheckRunWithState]
    next_position: tuple[datetime, uuid.UUID] | None


def list_check_runs(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    snapshot_id: uuid.UUID | None,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
) -> CheckRunPage:
    with uow:
        rows = uow.check_runs.list_runs(tenant_id, project_id, snapshot_id, after, limit + 1)
    if len(rows) <= limit:
        return CheckRunPage(rows, None)
    page = rows[:limit]
    return CheckRunPage(page, (page[-1].run.created_at, page[-1].run.id))


@dataclass(frozen=True)
class FindingPage:
    snapshot_id: uuid.UUID
    rows: list[CheckFindingRow]
    next_ordinal: int | None
    links: dict[str, FindingIssueLink] = field(default_factory=dict)


def list_findings(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    run_id: uuid.UUID,
    after_ordinal: int | None,
    limit: int,
    status: str | None,
    q: str | None,
) -> FindingPage:
    with uow:
        run = uow.check_runs.get_run(tenant_id, project_id, run_id)
        if run is None:
            raise AppError(404, NOT_FOUND, "check run not found", False)
        rows = uow.check_runs.list_findings(
            tenant_id, project_id, run_id, after_ordinal, limit + 1, status, q
        )
        page = rows[:limit]
        links = uow.check_runs.issue_links(tenant_id, project_id, [r.fingerprint for r in page])
    snapshot_id = run.run.snapshot_id
    if len(rows) <= limit:
        return FindingPage(snapshot_id, rows, None, links)
    return FindingPage(snapshot_id, page, page[-1].ordinal, links)

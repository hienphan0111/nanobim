"""``getIssueFindingStatus``: does a finding-linked issue still fail in the newest rescan?

Read-only. A finding missing from a rescan proves nothing unless the rescan is a full
(SUCCEEDED) run over the same scope that evaluated the same rule version.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from nanobim_backend.app.errors import AppError
from nanobim_backend.app.messages import NOT_FOUND
from nanobim_backend.app.ports import CheckRunWithState, UnitOfWork

STILL_FAILING = "STILL_FAILING"
NOT_FOUND_RESULT = "NOT_FOUND"
NOT_EVALUATED = "NOT_EVALUATED"


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _evaluated_rule(run: CheckRunWithState, rule_id: str, rule_version_id: uuid.UUID) -> bool:
    summaries = run.run.rule_summaries
    if not isinstance(summaries, list):
        return False
    return any(
        isinstance(s, dict)
        and s.get("ruleId") == rule_id
        and s.get("ruleVersionId") == str(rule_version_id)
        for s in summaries
    )


def get_issue_finding_status(
    uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID, issue_id: uuid.UUID
) -> dict[str, Any]:
    with uow:
        issue = uow.issues.get(tenant_id, project_id, issue_id)
        if issue is None or issue.finding_id is None or issue.finding_fingerprint is None:
            raise AppError(404, NOT_FOUND, "issue not found", False)
        origin = uow.check_runs.get_finding_by_id(tenant_id, project_id, issue.finding_id)
        origin_run = (
            None
            if origin is None
            else uow.check_runs.get_run(tenant_id, project_id, origin.finding.run_id)
        )
        if origin is None or origin_run is None:
            raise AppError(404, NOT_FOUND, "issue not found", False)
        finding = origin.finding
        body: dict[str, Any] = {
            "issueId": str(issue.id),
            "findingId": str(finding.id),
            "originRunId": str(origin_run.run.id),
            "ruleId": finding.rule_id,
            "ruleVersion": finding.rule_version,
            "elementUniqueId": finding.element_unique_id,
            "latest": None,
        }
        latest = uow.check_runs.latest_terminal_run(
            tenant_id,
            project_id,
            origin.binding_id,
            (origin_run.run.created_at, origin_run.run.id),
        )
        if latest is None or latest.run.completed_at is None:
            return body
        match = uow.check_runs.get_finding_by_fingerprint(
            tenant_id, project_id, latest.run.id, issue.finding_fingerprint
        )
    entry: dict[str, Any] = {
        "runId": str(latest.run.id),
        "state": latest.state,
        "completedAt": _iso(latest.run.completed_at),
    }
    if match is not None and match.status == "FAIL":
        entry.update(
            result=STILL_FAILING,
            findingId=str(match.id),
            actual=match.actual,
            expected=match.expected,
        )
    elif (
        match is None
        and latest.state == "SUCCEEDED"
        and latest.run.scope_hash == origin_run.run.scope_hash
        and _evaluated_rule(latest, finding.rule_id, finding.rule_version_id)
    ):
        entry["result"] = NOT_FOUND_RESULT
    else:
        entry["result"] = NOT_EVALUATED
    body["latest"] = entry
    return body

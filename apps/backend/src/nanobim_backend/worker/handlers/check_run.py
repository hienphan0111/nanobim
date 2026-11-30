"""``check.run``: evaluate a ruleset against a stored model snapshot and store the findings.

Decide outside a transaction-scoped commit, write inside ``ctx.committing(state)``. Snapshot
pages are streamed in ``page_index`` order with a cancel checkpoint per page. A cancel or any
failure writes nothing, so an unfinished run keeps null results. A retry after a lost commit
skips writes for a completed run under its lock. Findings also use deterministic ids and
``ON CONFLICT DO NOTHING``; ``set_results`` is guarded by ``completed_at IS NULL``.
Audit carries counts only, never element values.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator, Mapping
from datetime import UTC, datetime
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.ports import CheckFindingRow, JsonValue
from nanobim_backend.domain.jobs import JobState
from nanobim_backend.domain.leases import LeaseLost
from nanobim_backend.domain.rules.evaluate import SnapshotState, evaluate_ruleset
from nanobim_backend.domain.rules.findings import finding_fingerprint, map_findings
from nanobim_backend.worker.runner import Handler, JobContext, UnitOfWorkFactory

AUDIT_COMPLETED = "check_run.completed"
SNAPSHOT_COMPLETE = "COMPLETE"
SNAPSHOT_PARTIAL = "PARTIAL"
_COVERAGE_KEYS = ("expected", "read", "unsupported", "failed")


def make_check_run_handler(uow_factory: UnitOfWorkFactory) -> Handler:
    def handle(ctx: JobContext) -> None:
        lease = ctx.lease

        def checkpoint() -> None:
            ctx.checkpoint()
            # Evaluation continues after the page stream is exhausted; keep its lease alive too.
            ctx.heartbeat()

        uow = uow_factory()
        with uow:
            payload = uow.outbox.accepted_job_payload(
                lease.tenant_id, lease.project_id, lease.job_id
            )
            run_id = uuid.UUID(str((payload or {})["runId"]))
            found = uow.check_runs.get_run(lease.tenant_id, lease.project_id, run_id)
            if found is None:
                raise LookupError("check run not found")
            run = found.run
            snapshot = uow.model_snapshots.get(lease.tenant_id, lease.project_id, run.snapshot_id)
            if snapshot is None:
                raise LookupError("snapshot not found")
            if snapshot.state not in (SNAPSHOT_COMPLETE, SNAPSHOT_PARTIAL):
                raise LookupError("snapshot is not sealed")
            ruleset = uow.ruleset_versions.get(run.ruleset_version_id)
            if ruleset is None:
                raise LookupError("ruleset version not found")
            snapshot_state: SnapshotState = (
                "COMPLETE" if snapshot.state == SNAPSHOT_COMPLETE else "PARTIAL"
            )
            fields = [str(f) for f in snapshot.fields] if isinstance(snapshot.fields, list) else []
            binding_id = snapshot.binding_id
            snapshot_coverage = snapshot.coverage if isinstance(snapshot.coverage, dict) else {}

            def elements() -> Iterator[Mapping[str, object]]:
                for page in uow.model_snapshots.iter_pages(
                    lease.tenant_id, lease.project_id, snapshot.id
                ):
                    checkpoint()
                    if isinstance(page.elements, list):
                        yield from (e for e in page.elements if isinstance(e, dict))

            result = evaluate_ruleset(
                {"rules": ruleset.rules},
                snapshot_state,
                fields,
                {k: snapshot_coverage.get(k) for k in _COVERAGE_KEYS},
                elements(),
                checkpoint,
            )
        checkpoint()

        rules = ruleset.rules
        version_ids = {
            (str(r["ruleId"]), int(str(r["version"]))): str(r["ruleVersionId"]) for r in rules
        }
        findings = map_findings(result.rows, run_id, version_ids)
        rows = [
            CheckFindingRow(
                tenant_id=lease.tenant_id,
                project_id=lease.project_id,
                run_id=run_id,
                ordinal=f["ordinal"],
                id=f["id"],
                rule_version_id=uuid.UUID(f["rule_version_id"]),
                rule_id=f["rule_id"],
                rule_version=f["rule_version"],
                status=f["status"],
                severity=f["severity"],
                element_unique_id=f["element_unique_id"],
                document_key=f["document_key"],
                actual=f["actual"],
                expected=f["expected"],
                reason=f["reason"],
                related_unique_ids=list(f["related_unique_ids"]),
                fingerprint=finding_fingerprint(
                    f["rule_id"],
                    f["rule_version"],
                    binding_id,
                    f["document_key"],
                    f["element_unique_id"],
                ),
            )
            for f in findings
        ]
        coverage: dict[str, Any] = {
            "elements": result.coverage["elements"],
            "rules": {
                "rules": result.coverage["rules"]["rules"],
                "evaluatedRows": result.coverage["rules"]["evaluated_rows"],
                "notEvaluatedRows": result.coverage["rules"]["not_evaluated_rows"],
            },
        }
        summaries: list[JsonValue] = [
            {
                "ruleVersionId": str(rule["ruleVersionId"]),
                "ruleId": str(s["rule_id"]),
                "title": str(s["title"]),
                "severity": str(s["severity"]),
                "pass": s["counts"]["PASS"],
                "fail": s["counts"]["FAIL"],
                "notApplicable": s["counts"]["NOT_APPLICABLE"],
                "notEvaluated": s["counts"]["NOT_EVALUATED"],
            }
            for rule, s in zip(rules, result.summary, strict=True)
        ]
        not_evaluated = result.coverage["rules"]["not_evaluated_rows"]
        outcome = (
            JobState.PARTIAL
            if snapshot_state == "PARTIAL" or not_evaluated > 0
            else JobState.SUCCEEDED
        )

        with ctx.committing(outcome):
            commit = uow_factory()
            with commit:
                owner = commit.leases.lock_job(lease)
                if not owner.holds_lease:
                    raise LeaseLost(lease.job_id)
                locked_run = commit.check_runs.lock_run(lease.tenant_id, lease.project_id, run_id)
                if locked_run is None:
                    raise LookupError("check run not found")
                if locked_run.completed_at is not None:
                    # A previous attempt committed the results and their audit together.
                    return
                commit.check_runs.insert_findings_bulk(rows)
                commit.check_runs.set_results(
                    lease.tenant_id,
                    lease.project_id,
                    run_id,
                    coverage,
                    summaries,
                    len(rows),
                    datetime.now(UTC),
                )
                record_audit(
                    commit,
                    scope_or_ids=(lease.tenant_id, lease.project_id, owner.requested_by),
                    action=AUDIT_COMPLETED,
                    entity_id=run_id,
                    entity_revision=1,
                    correlation_id=lease.correlation_id,
                    reason=(
                        f"state={outcome.value} findings={len(rows)} "
                        f"rules={result.coverage['rules']['rules']} "
                        f"notEvaluatedRows={not_evaluated}"
                    ),
                )

    return handle

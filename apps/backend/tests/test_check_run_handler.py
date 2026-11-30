"""check.run worker handler on real PostgreSQL."""

from __future__ import annotations

import logging
import uuid
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import replace
from typing import Any

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.app.checks import CHECK_JOB_SPEC
from nanobim_backend.app.jobs import accept_job_in_uow
from nanobim_backend.app.leases import claim_next
from nanobim_backend.app.ports import ModelSnapshotPageRow
from nanobim_backend.domain.rules.evaluate import EvaluateResult, SnapshotState, evaluate_ruleset
from nanobim_backend.domain.rules.findings import finding_fingerprint
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.model_snapshots_repo import SqlModelSnapshotRepository
from nanobim_backend.infra.ruleset_versions_repo import SqlRulesetVersionRepository
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.authorization import CapabilityAuthorization
from nanobim_backend.worker.handlers import HandlerDeps, build_handler_registry
from nanobim_backend.worker.handlers import check_run as check_run_handler
from nanobim_backend.worker.runner import JobRunner
from tests.test_authorization import member
from tests.test_check_runs_repo import NOW, Ctx
from tests.test_source_scan import Allow, SpyStore

MARK = "builtin:ALL_MODEL_MARK"
SENTINEL = "SENTINEL-8f3c1e"


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def el(uid: str, mark: str | None) -> dict[str, Any]:
    params = [] if mark is None else [{"parameterIdentity": MARK, "value": mark}]
    return {"uniqueId": uid, "documentKey": "K1", "parameters": params}


class Setup:
    def __init__(self, engine: Engine, settings: Settings) -> None:
        self.engine = engine
        self.ctx = Ctx(engine)
        self.settings = settings

    def make(
        self,
        pages: list[list[dict[str, Any]]],
        state: str = "COMPLETE",
        fields: list[str] | None = None,
        binding_id: uuid.UUID | None = None,
    ) -> uuid.UUID:
        """A sealed snapshot with ``pages`` and a queued check job; returns the run id."""
        w = self.ctx
        snap = w.snap(
            state=state,
            content_sha256="a" * 64,
            completed_at=NOW,
            fields=[MARK] if fields is None else fields,
            coverage={"expected": 3, "read": 3, "unsupported": 0, "failed": 0},
            binding_id=binding_id or w.binding_row.id,
            page_count=len(pages),
            element_count=sum(len(p) for p in pages),
        )
        w.put(snap)
        for i, elements in enumerate(pages):
            w.put_page(
                ModelSnapshotPageRow(
                    w.tenant, w.project, snap.id, i, list(elements), len(elements), "a" * 64
                )
            )
        job_id = uuid.uuid4()
        uow = SqlUnitOfWork(self.engine)
        with uow:
            accept_job_in_uow(
                uow,
                w.tenant,
                w.project,
                w.user,
                CHECK_JOB_SPEC,
                uuid.uuid4(),
                {"runId": str(job_id)},
                job_id=job_id,
            )
        run = w.run_row(snap.id, id=job_id)
        w.put_run(run)
        return job_id

    def run_once(self, auth: Any = None) -> bool:
        factory = lambda: SqlUnitOfWork(self.engine)  # noqa: E731
        registry = build_handler_registry(HandlerDeps(self.settings, SpyStore(), factory))
        return JobRunner(factory, self.settings, auth or Allow()).run_once(registry)

    def job_state(self, run_id: uuid.UUID) -> str:
        return str(self.q("SELECT state FROM jobs WHERE id = :i", i=run_id)[0][0])

    def findings(self, run_id: uuid.UUID) -> list[Any]:
        return self.q(
            "SELECT ordinal, id, rule_id, status, actual, reason FROM check_findings "
            "WHERE run_id = :i ORDER BY ordinal",
            i=run_id,
        )

    def fingerprints(self, run_id: uuid.UUID) -> dict[str, str]:
        rows = self.q(
            "SELECT element_unique_id, fingerprint FROM check_findings WHERE run_id = :i",
            i=run_id,
        )
        return {r[0]: r[1] for r in rows}

    def results(self, run_id: uuid.UUID) -> Any:
        return self.q(
            "SELECT coverage, rule_summaries, finding_count, completed_at FROM check_runs "
            "WHERE id = :i",
            i=run_id,
        )[0]

    def q(self, sql: str, **params: Any) -> list[Any]:
        with self.engine.begin() as conn:
            return list(conn.execute(text(sql), params).all())


@pytest.fixture
def s(db_engine: Engine, settings: Settings) -> Setup:
    return Setup(db_engine, settings)


def test_complete_snapshot_succeeds_with_findings_in_ordinal_order(s: Setup) -> None:
    run = s.make([[el("e1", ""), el("e2", "AB-1")], [el("e3", "AB-1")]])
    assert s.run_once()
    assert s.job_state(run) == "SUCCEEDED"
    found = s.findings(run)
    # rule-major rows: REQUIRED e1 FAIL (0); UNIQUE e2, e3 FAIL (4, 5)
    assert [(f.ordinal, f.status) for f in found] == [(0, "FAIL"), (4, "FAIL"), (5, "FAIL")]
    coverage, summaries, count, completed = s.results(run)
    assert count == 3 and completed is not None
    assert coverage == {
        "elements": {"expected": 3, "read": 3, "unsupported": 0, "failed": 0},
        "rules": {"rules": 3, "evaluatedRows": 7, "notEvaluatedRows": 0},
    }
    assert [x["ruleId"] for x in summaries] == [
        "mark-bat-buoc",
        "mark-khong-trung",
        "mark-dinh-dang",
    ]
    for x in summaries:
        assert x["pass"] + x["fail"] + x["notApplicable"] + x["notEvaluated"] == 3
        assert {"ruleVersionId", "title", "severity"} <= set(x)


def test_partial_snapshot_ends_partial(s: Setup) -> None:
    run = s.make([[el("e1", "M1")]], state="PARTIAL")
    assert s.run_once()
    assert s.job_state(run) == "PARTIAL"
    assert s.results(run).completed_at is not None


def test_every_rule_not_evaluated_is_partial_without_fail(s: Setup) -> None:
    run = s.make([[el("e1", "M1"), el("e2", "M1")]], fields=["builtin:OTHER"])
    assert s.run_once()
    assert s.job_state(run) == "PARTIAL"
    found = s.findings(run)
    assert len(found) == 6 and {f.status for f in found} == {"NOT_EVALUATED"}
    assert s.results(run).finding_count == 6


def test_cancel_between_pages_writes_nothing(
    s: Setup, monkeypatch: pytest.MonkeyPatch, db_engine: Engine
) -> None:
    run = s.make([[el("e1", "M1")], [el("e2", "M2")]])
    real = SqlModelSnapshotRepository.iter_pages

    def cancelling(self: SqlModelSnapshotRepository, *a: Any) -> Iterator[ModelSnapshotPageRow]:
        for n, page in enumerate(real(self, *a)):
            if n == 1:
                with db_engine.begin() as conn:
                    conn.execute(
                        text("UPDATE jobs SET state = 'CANCEL_REQUESTED' WHERE id = :i"),
                        {"i": run},
                    )
            yield page

    monkeypatch.setattr(SqlModelSnapshotRepository, "iter_pages", cancelling)
    assert s.run_once()
    assert s.job_state(run) == "CANCELLED"
    assert s.findings(run) == []
    r = s.results(run)
    assert (r.coverage, r.rule_summaries, r.finding_count, r.completed_at) == (None,) * 4


def test_missing_ruleset_fails_without_findings(s: Setup, monkeypatch: pytest.MonkeyPatch) -> None:
    run = s.make([[el("e1", "")]])
    monkeypatch.setattr(SqlRulesetVersionRepository, "get", lambda self, i: None)
    assert s.run_once()
    assert s.job_state(run) == "FAILED"
    assert s.findings(run) == [] and s.results(run).completed_at is None


def test_missing_snapshot_fails_without_results(s: Setup, monkeypatch: pytest.MonkeyPatch) -> None:
    run = s.make([[el("e1", "")]])
    monkeypatch.setattr(SqlModelSnapshotRepository, "get", lambda self, *a: None)
    assert s.run_once()
    assert s.job_state(run) == "FAILED"
    assert s.findings(run) == []
    assert tuple(s.results(run)) == (None,) * 4


def test_evaluator_checkpoints_extend_lease_after_pages_read(
    s: Setup, monkeypatch: pytest.MonkeyPatch
) -> None:
    run = s.make([[el("e1", "")]])
    s.settings = replace(s.settings, job_heartbeat_seconds=0)

    def evaluating(
        ruleset: Mapping[str, object],
        state: SnapshotState,
        fields: Iterable[str],
        coverage: object,
        elements: Iterable[Mapping[str, object]],
        checkpoint: Callable[[], None] | None = None,
    ) -> EvaluateResult:
        loaded = list(elements)
        # Model a lease near expiry after the last page, without sleeping.
        with s.engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE jobs SET lease_until = clock_timestamp() + interval '10 seconds' "
                    "WHERE id = :i"
                ),
                {"i": run},
            )
        assert checkpoint is not None
        checkpoint()
        assert s.q(
            "SELECT lease_until > clock_timestamp() + interval '20 seconds' "
            "FROM jobs WHERE id = :i",
            i=run,
        )[0][0]
        return evaluate_ruleset(ruleset, state, fields, coverage, loaded, checkpoint)

    monkeypatch.setattr(check_run_handler, "evaluate_ruleset", evaluating)
    assert s.run_once()
    assert s.job_state(run) == "SUCCEEDED"


def test_missing_run_row_fails(s: Setup) -> None:
    run = s.make([[el("e1", "")]])
    with s.engine.begin() as conn:
        conn.execute(text("DELETE FROM check_runs WHERE id = :i"), {"i": run})
    assert s.run_once()
    assert s.job_state(run) == "FAILED"


def test_retry_writes_identical_rows_once(s: Setup) -> None:
    run = s.make([[el("e1", ""), el("e2", "AB-1"), el("e3", "AB-1")]])
    assert s.run_once()
    first = s.findings(run)
    first_results = s.results(run)
    assert len(first) == 3
    with s.engine.begin() as conn:
        conn.execute(
            text("UPDATE jobs SET state = 'QUEUED', attempt = 0 WHERE id = :i"), {"i": run}
        )
    assert s.run_once()
    assert s.findings(run) == first
    assert s.results(run) == first_results
    assert s.results(run).finding_count == 3
    audits = s.q(
        "SELECT id FROM audit_records WHERE entity_id = :i AND action = 'check_run.completed'",
        i=run,
    )
    assert len(audits) == 1


def test_audit_and_logs_carry_no_element_values(s: Setup, caplog: pytest.LogCaptureFixture) -> None:
    run = s.make([[el("e1", SENTINEL), el("e2", SENTINEL)]])
    with caplog.at_level(logging.DEBUG):
        assert s.run_once()
    rows = s.q("SELECT * FROM audit_records WHERE entity_id = :i", i=run)
    assert [r.action for r in rows if r.action == "check_run.completed"] == ["check_run.completed"]
    assert SENTINEL not in repr(rows) and SENTINEL not in caplog.text
    # The finding itself keeps the value; only audit and logs must not.
    assert any(f.actual == SENTINEL for f in s.findings(run))


def test_requester_without_model_read_is_denied_at_claim(s: Setup, db_engine: Engine) -> None:
    run = s.make([[el("e1", "")]])
    # No membership at all: denied.
    assert (
        claim_next(SqlUnitOfWork(db_engine), uuid.uuid4(), 30.0, CapabilityAuthorization()) is None
    )
    assert s.job_state(run) == "FAILED"
    assert s.findings(run) == []


def test_viewer_with_model_read_is_claimed(s: Setup, db_engine: Engine) -> None:
    run = s.make([[el("e1", "")]])
    member(db_engine, s.ctx.tenant, s.ctx.project, s.ctx.user, "VIEWER")
    assert s.run_once(CapabilityAuthorization())
    assert s.job_state(run) == "SUCCEEDED"


def test_fingerprints_match_across_snapshots_of_one_binding_not_across_bindings(s: Setup) -> None:
    other = s.ctx.row("K2")
    s.ctx.store(other)
    first = s.make([[el("e1", ""), el("e2", "")]])
    second = s.make([[el("e1", ""), el("e2", "")]])
    elsewhere = s.make([[el("e1", ""), el("e2", "")]], binding_id=other.id)
    # ``Ctx.run_row`` also queues a payload-less stray job per run; drain until all three ran.
    for _ in range(6):
        s.run_once()
    assert {s.job_state(r) for r in (first, second, elsewhere)} == {"SUCCEEDED"}
    a, b, c = (s.fingerprints(r) for r in (first, second, elsewhere))
    assert a and set(a) == {"e1", "e2"}
    assert a == b
    for uid in a:
        assert len(a[uid]) == 64
        assert c[uid] != a[uid]
    assert a["e1"] != a["e2"]
    binding = s.ctx.binding_row.id
    expected = finding_fingerprint(
        s.q(
            "SELECT rule_id FROM check_findings WHERE run_id = :i AND element_unique_id = 'e1'",
            i=first,
        )[0][0],
        1,
        binding,
        "K1",
        "e1",
    )
    assert a["e1"] == expected

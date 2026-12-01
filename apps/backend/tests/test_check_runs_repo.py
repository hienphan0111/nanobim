"""Check run tables and repository on real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.jobs import accept_job
from nanobim_backend.app.ports import CheckFindingRow, CheckRunRow
from nanobim_backend.domain.jobs import JobSpec, RetryClass
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_model_snapshots_repo import Ctx as SnapCtx
from tests.test_scopes_repo import _project, _tenant, _user

BASELINE = uuid.UUID("00000000-0000-4000-8000-0000000005a0")
NOW = datetime(2026, 11, 28, tzinfo=UTC)
SPEC = JobSpec("check.run", RetryClass.IDEMPOTENT_READ, 3)


class Ctx(SnapCtx):
    def job(self, project: uuid.UUID | None = None) -> uuid.UUID:
        return accept_job(
            SqlUnitOfWork(self.engine),
            self.tenant,
            project or self.project,
            self.user,
            SPEC,
            uuid.uuid4(),
        )

    def run_row(self, snapshot_id: uuid.UUID, **overrides: object) -> CheckRunRow:
        row = CheckRunRow(
            tenant_id=self.tenant,
            project_id=self.project,
            id=self.job(),
            snapshot_id=snapshot_id,
            ruleset_version_id=BASELINE,
            scope_hash="a" * 64,
            coverage=None,
            rule_summaries=None,
            finding_count=None,
            created_at=NOW,
            created_by=self.user,
            completed_at=None,
        )
        # Tests override heterogeneous dataclass fields, which cannot share one value type.
        return replace(row, **overrides)  # type: ignore[arg-type]

    def finding(self, run: CheckRunRow, ordinal: int, **overrides: object) -> CheckFindingRow:
        row = CheckFindingRow(
            tenant_id=run.tenant_id,
            project_id=run.project_id,
            run_id=run.id,
            ordinal=ordinal,
            id=uuid.uuid4(),
            rule_version_id=uuid.uuid4(),
            rule_id="mark-bat-buoc",
            rule_version=1,
            status="FAIL",
            severity="HIGH",
            element_unique_id=f"el-{ordinal}",
            document_key="K1",
            actual=None,
            expected="non-empty",
            reason=None,
            related_unique_ids=[],
            fingerprint="f" * 64,
        )
        return replace(row, **overrides)  # type: ignore[arg-type]

    def put_run(self, row: CheckRunRow) -> None:
        with SqlUnitOfWork(self.engine) as uow:
            uow.check_runs.insert_run(row)

    def put_findings(self, *rows: CheckFindingRow) -> None:
        with SqlUnitOfWork(self.engine) as uow:
            uow.check_runs.insert_findings_bulk(rows)

    def setup(self) -> tuple[CheckRunRow, CheckRunRow]:
        """A run on a stored snapshot, plus a second run for the same snapshot."""
        snap = self.snap()
        self.put(snap)
        a, b = self.run_row(snap.id), self.run_row(snap.id)
        self.put_run(a)
        return a, b


def test_migration_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE check_runs_0031_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/check_runs_0031_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0030")
            conn.commit()
            conn.execute(
                text(
                    "INSERT INTO jobs (id, tenant_id, project_id, requested_by, kind, "
                    "correlation_id, retry_class, max_attempts) VALUES (:i, :i, :i, :i, "
                    "'x', :i, 'NEVER', 1)"
                ),
                {"i": uuid.uuid4()},
            )
            conn.commit()
            before = conn.execute(text("SELECT * FROM jobs ORDER BY id")).all()
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('check_findings')")).scalar()
            assert conn.execute(text("SELECT * FROM jobs ORDER BY id")).all() == before
            command.downgrade(config, "0030")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('check_runs')")).scalar() is None
            assert conn.execute(text("SELECT to_regclass('check_findings')")).scalar() is None
            assert not conn.execute(
                text("SELECT 1 FROM pg_constraint WHERE conname = 'uq_jobs_tenant_project_id'")
            ).all()
            assert conn.execute(text("SELECT * FROM jobs ORDER BY id")).all() == before
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('check_runs')")).scalar()
    finally:
        engine.dispose()


def test_run_roundtrip_with_job_state(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    run, _ = w.setup()
    with SqlUnitOfWork(db_engine) as uow:
        got = uow.check_runs.get_run(w.tenant, w.project, run.id)
        assert got is not None
        assert (got.run, got.state) == (run, "QUEUED")
        assert uow.check_runs.lock_run(w.tenant, w.project, run.id) == run
        assert uow.check_runs.get_run(w.tenant, uuid.uuid4(), run.id) is None
        assert uow.check_runs.lock_run(w.tenant, w.project, uuid.uuid4()) is None


def test_run_must_be_a_job_of_same_tenant_and_project(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap = w.snap()
    w.put(snap)
    other = _project(db_engine, w.tenant, code="P-2")
    with pytest.raises(IntegrityError, match="fk_check_runs_job"):
        w.put_run(w.run_row(snap.id, id=uuid.uuid4()))
    with pytest.raises(IntegrityError, match="fk_check_runs_job"):
        w.put_run(w.run_row(snap.id, id=w.job(other)))


def test_snapshot_of_another_project_rejected(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap = w.snap()
    w.put(snap)
    other = _project(db_engine, w.tenant, code="P-2")
    job = w.job(other)
    with pytest.raises(IntegrityError, match="fk_check_runs_snapshot"):
        w.put_run(w.run_row(snap.id, id=job, project_id=other))
    with pytest.raises(IntegrityError, match="fk_check_runs_ruleset_version"):
        w.put_run(w.run_row(snap.id, ruleset_version_id=uuid.uuid4()))
    with pytest.raises(IntegrityError, match="ck_check_runs_finding_count"):
        w.put_run(w.run_row(snap.id, finding_count=-1))


def test_creator_of_another_tenant_rejected(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap = w.snap()
    w.put(snap)
    foreign = _user(db_engine, _tenant(db_engine))
    with pytest.raises(IntegrityError, match="fk_check_runs_creator"):
        w.put_run(w.run_row(snap.id, created_by=foreign))


def test_nonexistent_creator_rejected(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap = w.snap()
    w.put(snap)
    with pytest.raises(IntegrityError, match="fk_check_runs_creator"):
        w.put_run(w.run_row(snap.id, created_by=uuid.uuid4()))


def test_finding_constraints(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    run, _ = w.setup()
    with pytest.raises(IntegrityError, match="ck_check_findings_status"):
        w.put_findings(w.finding(run, 0, status="PASS"))
    with pytest.raises(IntegrityError, match="ck_check_findings_related"):
        w.put_findings(w.finding(run, 0, related_unique_ids=[f"u{i}" for i in range(21)]))
    with pytest.raises(IntegrityError, match="ck_check_findings_ordinal"):
        w.put_findings(w.finding(run, -1))
    with pytest.raises(IntegrityError, match="fk_check_findings_run"):
        w.put_findings(w.finding(replace(run, id=uuid.uuid4()), 0))
    w.put_findings(w.finding(run, 0, related_unique_ids=[f"u{i}" for i in range(20)]))
    w.put_findings(w.finding(run, 1, status="NOT_EVALUATED", actual="x", reason="NO_VALUE"))


def test_bulk_insert_is_idempotent_and_batched(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    run, _ = w.setup()
    rows = [w.finding(run, i) for i in range(1203)]
    w.put_findings(*rows)
    w.put_findings(*rows)
    w.put_findings(*[replace(r, id=uuid.uuid4()) for r in rows[:5]])
    with SqlUnitOfWork(db_engine) as uow:
        found = uow.check_runs.list_findings(w.tenant, w.project, run.id, None, 5000)
    assert found == rows


def test_set_results_only_once(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    run, _ = w.setup()
    args = (w.tenant, w.project, run.id)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.check_runs.set_results(*args, {"read": []}, [{"r": 1}], 2, NOW)
    with SqlUnitOfWork(db_engine) as uow:
        assert not uow.check_runs.set_results(*args, {"read": [1]}, [], 9, NOW + timedelta(1))
    with SqlUnitOfWork(db_engine) as uow:
        got = uow.check_runs.get_run(*args)
    assert got is not None
    assert got.run == replace(
        run, coverage={"read": []}, rule_summaries=[{"r": 1}], finding_count=2, completed_at=NOW
    )


def test_list_runs_keyset_with_equal_created_at(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap, snap2 = w.snap(), w.snap()
    w.put(snap, snap2)
    runs = [w.run_row(snap.id) for _ in range(3)]
    runs.append(w.run_row(snap.id, created_at=NOW + timedelta(seconds=1)))
    runs.append(w.run_row(snap2.id))
    for r in runs:
        w.put_run(r)
    expected = sorted(runs, key=lambda r: (r.created_at, r.id), reverse=True)
    seen: list[CheckRunRow] = []
    after: tuple[datetime, uuid.UUID] | None = None
    with SqlUnitOfWork(db_engine) as uow:
        while page := uow.check_runs.list_runs(w.tenant, w.project, None, after, 2):
            seen += [p.run for p in page]
            after = (page[-1].run.created_at, page[-1].run.id)
        only = uow.check_runs.list_runs(w.tenant, w.project, snap2.id, None, 10)
        assert uow.check_runs.list_runs(w.tenant, uuid.uuid4(), None, None, 10) == []
    assert seen == expected
    assert [p.run for p in only] == [runs[4]]


def test_list_findings_paging_status_and_literal_search(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    run, _ = w.setup()
    rows = [
        w.finding(run, 0, element_unique_id="a%b"),
        w.finding(run, 1, element_unique_id="axb", status="NOT_EVALUATED"),
        w.finding(run, 2, element_unique_id="a_b", rule_id="r_1"),
        w.finding(run, 3, element_unique_id="a\\b"),
        w.finding(run, 4, element_unique_id="rXY", rule_id="other"),
    ]
    w.put_findings(*rows[::-1])
    with SqlUnitOfWork(db_engine) as uow:
        repo = uow.check_runs

        def ords(**kw: object) -> list[int]:
            args = {"after_ordinal": None, "limit": 10, **kw}
            return [f.ordinal for f in repo.list_findings(w.tenant, w.project, run.id, **args)]  # type: ignore[arg-type]

        assert ords() == [0, 1, 2, 3, 4]
        assert ords(after_ordinal=1, limit=2) == [2, 3]
        assert ords(status="NOT_EVALUATED") == [1]
        assert ords(q="%") == [0]
        assert ords(q="a_b") == [2]
        assert ords(q="\\") == [3]
        assert ords(q="r_1") == [2]
        assert ords(q="other") == [4]
        assert repo.list_findings(w.tenant, uuid.uuid4(), run.id, None, 10) == []


def test_deleting_run_cascades_findings(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    run, _ = w.setup()
    w.put_findings(w.finding(run, 0), w.finding(run, 1))
    with db_engine.begin() as conn:
        conn.execute(text("DELETE FROM check_runs WHERE id = :id"), {"id": run.id})
        assert conn.execute(text("SELECT count(*) FROM check_findings")).scalar() == 0

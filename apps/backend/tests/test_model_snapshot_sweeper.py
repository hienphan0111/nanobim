"""Stale RECEIVING model snapshot sweep on real PostgreSQL, plus runner pacing."""

from __future__ import annotations

from dataclasses import replace
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.app.model_snapshot_sweeper import sweep_stale_model_snapshots
from nanobim_backend.app.ports import AuthorizationCheck, ModelSnapshotRow, UnitOfWork
from nanobim_backend.infra.config import ConfigError, Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.runner import JobRunner
from tests.test_model_snapshots_repo import NOW, SHA, Ctx


def _done(w: Ctx, state: str, age: timedelta) -> ModelSnapshotRow:
    return w.snap(created_at=NOW - age, state=state, content_sha256=SHA, completed_at=NOW - age)


def test_deletes_only_stale_receiving_with_pages(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    stale = w.snap(created_at=NOW - timedelta(minutes=61))
    fresh = w.snap(created_at=NOW - timedelta(minutes=59))
    complete = _done(w, "COMPLETE", timedelta(days=30))
    partial = _done(w, "PARTIAL", timedelta(days=30))
    w.put(stale, fresh, complete, partial)
    assert sweep_stale_model_snapshots(SqlUnitOfWork(db_engine), NOW) == 1
    with SqlUnitOfWork(db_engine) as uow:
        repo = uow.model_snapshots
        assert repo.get(w.tenant, w.project, stale.id) is None
        for kept in (fresh, complete, partial):
            assert repo.get(w.tenant, w.project, kept.id) is not None


def test_pages_of_stale_snapshot_are_deleted(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    stale = w.snap(created_at=NOW - timedelta(hours=2))
    w.put(stale)
    w.put_page(w.page(stale, 0))
    assert sweep_stale_model_snapshots(SqlUnitOfWork(db_engine), NOW) == 1
    with db_engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM model_snapshot_pages")).scalar() == 0


def test_locked_row_is_skipped(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    stale = w.snap(created_at=NOW - timedelta(hours=2))
    locked = w.snap(created_at=NOW - timedelta(hours=2))
    w.put(stale, locked)
    with SqlUnitOfWork(db_engine) as holder:
        holder.model_snapshots.lock_for_update(w.tenant, w.project, locked.id)
        assert sweep_stale_model_snapshots(SqlUnitOfWork(db_engine), NOW) == 1
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.model_snapshots.get(w.tenant, w.project, locked.id) is not None


def test_more_rows_than_batch_are_deleted_across_batches(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    rows = [w.snap(created_at=NOW - timedelta(hours=2)) for _ in range(5)]
    w.put(*rows)
    assert sweep_stale_model_snapshots(SqlUnitOfWork(db_engine), NOW, timedelta(hours=1), 2) == 5
    assert sweep_stale_model_snapshots(SqlUnitOfWork(db_engine), NOW, timedelta(hours=1), 2) == 0


def test_batch_must_be_positive() -> None:
    with pytest.raises(ValueError):
        sweep_stale_model_snapshots(Mock(spec=UnitOfWork), NOW, batch=0)


def test_runner_sweeps_once_per_interval(settings: Settings) -> None:
    settings = replace(
        settings, model_snapshot_sweep_interval_seconds=300.0, model_snapshot_sweep_limit=7
    )
    runner = JobRunner(lambda: Mock(spec=UnitOfWork), settings, Mock(spec=AuthorizationCheck))
    clock = Mock(return_value=100.0)
    target = "nanobim_backend.worker.runner.model_snapshot_sweeper.sweep_stale_model_snapshots"
    with (
        patch("nanobim_backend.worker.runner.time", SimpleNamespace(monotonic=clock)),
        patch(target, return_value=3) as sweep,
    ):
        assert runner.sweep_model_snapshots_if_due() == 3
        args = sweep.call_args.args
        assert args[2] == timedelta(hours=1) and args[3] == 7
        clock.return_value = 399.9
        assert runner.sweep_model_snapshots_if_due() is None
        assert sweep.call_count == 1
        clock.return_value = 400.0
        assert runner.sweep_model_snapshots_if_due() == 3
        assert sweep.call_count == 2


def test_runner_failure_is_logged_by_class_only(
    settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    runner = JobRunner(lambda: Mock(spec=UnitOfWork), settings, Mock(spec=AuthorizationCheck))
    target = "nanobim_backend.worker.runner.model_snapshot_sweeper.sweep_stale_model_snapshots"
    with patch(target, side_effect=OSError("SECRET-KEY")):
        assert runner.sweep_model_snapshots_if_due() is None
    assert "OSError" in caplog.text and "SECRET-KEY" not in caplog.text


def test_settings_default_to_upload_interval_and_validate(env: dict[str, str]) -> None:
    s = Settings.from_env(env)
    assert s.model_snapshot_sweep_interval_seconds == s.upload_sweep_interval_seconds
    assert s.model_snapshot_max_age_seconds == 3600.0
    s = Settings.from_env({**env, "NANOBIM_UPLOAD_SWEEP_INTERVAL_SECONDS": "42"})
    assert s.model_snapshot_sweep_interval_seconds == 42.0
    with pytest.raises(ConfigError):
        Settings.from_env({**env, "NANOBIM_MODEL_SNAPSHOT_MAX_AGE_SECONDS": "0"})

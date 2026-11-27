import logging
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from nanobim_backend.app.lease_sweeper import SweepResult
from nanobim_backend.app.ports import AuthorizationCheck, UnitOfWork
from nanobim_backend.infra.config import Settings
from nanobim_backend.worker.runner import JobRunner


def test_runner_sweeps_at_configured_interval_before_claiming(settings: Settings) -> None:
    settings = replace(
        settings,
        job_sweep_interval_seconds=7.0,
        job_sweep_limit=2,
        job_retry_base_seconds=10.0,
        job_retry_cap_seconds=40.0,
    )
    uow = Mock(spec=UnitOfWork)
    runner = JobRunner(lambda: uow, settings, Mock(spec=AuthorizationCheck))
    calls = Mock()
    calls.sweep.return_value = SweepResult()
    calls.claim.return_value = None
    clock = Mock(return_value=100.0)
    with (
        patch("nanobim_backend.worker.runner.time", SimpleNamespace(monotonic=clock)),
        patch("nanobim_backend.worker.runner.lease_sweeper.sweep_expired", calls.sweep),
        patch("nanobim_backend.worker.runner.idempotency.purge_expired", return_value=0),
        patch("nanobim_backend.worker.runner.leases.claim_next", calls.claim),
    ):
        assert runner.run_once({}) is False
        calls.sweep.assert_called_once_with(uow, 2, base=10.0, cap=40.0)
        assert [call[0] for call in calls.mock_calls] == ["sweep", "claim"]
        clock.return_value = 106.9
        assert runner.run_once({}) is False
        assert calls.sweep.call_count == 1
        clock.return_value = 107.0
        assert runner.run_once({}) is False
        assert calls.sweep.call_count == 2
        assert calls.claim.call_count == 3


def test_sweep_failure_logs_no_private_content_and_retries_next_interval(
    settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    uow = Mock(spec=UnitOfWork)
    runner = JobRunner(lambda: uow, settings, Mock(spec=AuthorizationCheck))
    clock = Mock(return_value=100.0)
    with (
        patch("nanobim_backend.worker.runner.time", SimpleNamespace(monotonic=clock)),
        patch(
            "nanobim_backend.worker.runner.lease_sweeper.sweep_expired",
            side_effect=[RuntimeError("PRIVATE-SENTINEL"), SweepResult()],
        ) as sweep,
        patch("nanobim_backend.worker.runner.idempotency.purge_expired", return_value=0),
        patch(
            "nanobim_backend.worker.runner.model_snapshot_sweeper.sweep_stale_model_snapshots",
            return_value=0,
        ),
        patch("nanobim_backend.worker.runner.leases.claim_next", return_value=None) as claim,
        caplog.at_level(logging.ERROR),
    ):
        assert runner.run_once({}) is False
        claim.assert_called_once()
        assert len(caplog.records) == 1
        record = caplog.records[0]
        assert "RuntimeError" in record.getMessage()
        assert "INTERNAL_ERROR" in record.getMessage()
        assert "PRIVATE-SENTINEL" not in record.getMessage()
        assert record.exc_info is None and record.exc_text is None
        clock.return_value += settings.job_sweep_interval_seconds
        assert runner.sweep_if_due() == SweepResult()
        assert sweep.call_count == 2


def test_runner_purges_idempotency_once_per_interval(settings: Settings) -> None:
    settings = replace(
        settings,
        idempotency_purge_interval_seconds=300.0,
        idempotency_purge_limit=42,
        job_sweep_interval_seconds=1.0,
    )
    uow = Mock(spec=UnitOfWork)
    runner = JobRunner(lambda: uow, settings, Mock(spec=AuthorizationCheck))
    clock = Mock(return_value=100.0)
    with (
        patch("nanobim_backend.worker.runner.time", SimpleNamespace(monotonic=clock)),
        patch("nanobim_backend.worker.runner.lease_sweeper.sweep_expired"),
        patch("nanobim_backend.worker.runner.idempotency.purge_expired", return_value=0) as purge,
        patch("nanobim_backend.worker.runner.leases.claim_next", return_value=None),
    ):
        runner.run_once({})
        purge.assert_called_once_with(uow, 42)
        clock.return_value = 399.9
        runner.run_once({})
        assert purge.call_count == 1
        clock.return_value = 400.0
        runner.run_once({})
        assert purge.call_count == 2


def test_purge_failure_is_logged_and_claiming_continues(
    settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    uow = Mock(spec=UnitOfWork)
    runner = JobRunner(lambda: uow, settings, Mock(spec=AuthorizationCheck))
    with (
        patch(
            "nanobim_backend.worker.runner.model_snapshot_sweeper.sweep_stale_model_snapshots",
            return_value=0,
        ),
        patch("nanobim_backend.worker.runner.lease_sweeper.sweep_expired"),
        patch(
            "nanobim_backend.worker.runner.idempotency.purge_expired",
            side_effect=RuntimeError("PRIVATE-SENTINEL"),
        ),
        patch("nanobim_backend.worker.runner.leases.claim_next", return_value=None) as claim,
        caplog.at_level(logging.ERROR),
    ):
        assert runner.run_once({}) is False
        claim.assert_called_once()
    messages = [r.getMessage() for r in caplog.records]
    assert len(messages) == 1
    assert "RuntimeError" in messages[0] and "INTERNAL_ERROR" in messages[0]
    assert "PRIVATE-SENTINEL" not in messages[0]

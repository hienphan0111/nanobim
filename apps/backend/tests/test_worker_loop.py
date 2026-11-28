import threading
import uuid
from collections.abc import Mapping
from unittest.mock import Mock, patch

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.app.jobs import accept_job
from nanobim_backend.domain.jobs import JobSpec, RetryClass
from nanobim_backend.infra.config import ConfigError, Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.__main__ import main
from nanobim_backend.worker.handlers import HandlerDeps, build_handler_registry
from nanobim_backend.worker.runner import Handler, JobContext, JobRunner

SPEC = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)


class Allow:
    def still_allowed(self, *args: object) -> bool:
        return True


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def make_job(engine: Engine) -> uuid.UUID:
    return accept_job(
        SqlUnitOfWork(engine), uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), SPEC, uuid.uuid4()
    )


def state(engine: Engine, job_id: uuid.UUID) -> str:
    with engine.connect() as conn:
        return str(
            conn.execute(text("SELECT state FROM jobs WHERE id = :i"), {"i": job_id}).one()[0]
        )


def runner_for(engine: Engine, settings: Settings) -> JobRunner:
    return JobRunner(lambda: SqlUnitOfWork(engine), settings, Allow())


def test_processes_jobs_in_order_then_idles(db_engine: Engine, settings: Settings) -> None:
    first, second = make_job(db_engine), make_job(db_engine)
    stop = threading.Event()
    seen: list[uuid.UUID] = []
    sleeps: list[float] = []

    def handler(ctx: JobContext) -> None:
        seen.append(ctx.lease.job_id)

    def idle_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        stop.set()

    runner_for(db_engine, settings).run_forever(
        {"ifc.import": handler}, stop=stop, idle_sleep=idle_sleep
    )
    assert seen == [first, second]
    assert sleeps == [settings.worker_idle_poll_seconds]


def test_stop_inside_handler_lets_job_commit_and_claims_no_more(
    db_engine: Engine, settings: Settings
) -> None:
    first, second = make_job(db_engine), make_job(db_engine)
    stop = threading.Event()

    def handler(ctx: JobContext) -> None:
        stop.set()
        with ctx.committing():
            pass

    sleeps: list[float] = []
    runner_for(db_engine, settings).run_forever(
        {"ifc.import": handler}, stop=stop, idle_sleep=sleeps.append
    )
    assert state(db_engine, first) == "SUCCEEDED"
    assert state(db_engine, second) == "QUEUED"
    assert sleeps == []


def test_run_once_exception_does_not_end_loop(
    db_engine: Engine, settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    job = make_job(db_engine)
    stop = threading.Event()
    runner = runner_for(db_engine, settings)
    real = runner.run_once
    calls = 0

    def flaky(registry: Mapping[str, Handler]) -> bool:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("PRIVATE-SENTINEL")
        return real(registry)

    def handler(ctx: JobContext) -> None:
        stop.set()
        with ctx.committing():
            pass

    sleeps: list[float] = []
    with patch.object(runner, "run_once", flaky):
        runner.run_forever({"ifc.import": handler}, stop=stop, idle_sleep=sleeps.append)
    assert sleeps == [settings.worker_idle_poll_seconds]
    assert state(db_engine, job) == "SUCCEEDED"
    assert "RuntimeError" in caplog.text
    assert "PRIVATE-SENTINEL" not in caplog.text


def test_registry_has_source_scan_and_check_run(settings: Settings) -> None:
    deps = HandlerDeps(settings, Mock(), lambda: Mock())
    assert set(build_handler_registry(deps)) == {"source.scan", "check.run"}


def test_main_with_preset_stop_returns_zero(
    env: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    stop = threading.Event()
    stop.set()
    # Startup wiring must not consult the AWS credential chain or instance metadata in tests.
    with patch("nanobim_backend.worker.__main__.S3ObjectStore.from_settings"):
        assert main([], stop=stop) == 0


@pytest.mark.parametrize("value", ["0", "-1"])
def test_idle_poll_must_be_positive(env: dict[str, str], value: str) -> None:
    assert Settings.from_env(env).worker_idle_poll_seconds == 1.0
    env["NANOBIM_WORKER_IDLE_POLL_SECONDS"] = value
    with pytest.raises(ConfigError, match="NANOBIM_WORKER_IDLE_POLL_SECONDS"):
        Settings.from_env(env)

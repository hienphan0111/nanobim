"""Worker entry point: ``--check`` validates settings; otherwise run the job loop until stopped."""

import argparse
import logging
import signal
import sys
import threading
from collections.abc import Sequence
from functools import partial

from nanobim_backend.infra.config import ConfigError, Settings
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.object_store_s3 import S3ObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.authorization import CapabilityAuthorization
from nanobim_backend.worker.handlers import HandlerDeps, build_handler_registry
from nanobim_backend.worker.runner import JobRunner


def main(argv: Sequence[str] | None = None, *, stop: threading.Event | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nanobim_backend.worker")
    parser.add_argument("--check", action="store_true", help="load settings and exit")
    args = parser.parse_args(argv)
    try:
        settings = Settings.from_env()
    except ConfigError as exc:
        print(f"configuration error: {exc}", file=sys.stderr)
        return 2
    if args.check:
        return 0
    logging.basicConfig(level=logging.INFO)
    stop_event = stop if stop is not None else threading.Event()
    engine = make_engine(settings.database_url)  # connects lazily
    uow_factory = partial(SqlUnitOfWork, engine)
    deps = HandlerDeps(settings, S3ObjectStore.from_settings(settings), uow_factory)
    runner = JobRunner(
        uow_factory, settings, CapabilityAuthorization(), object_store=deps.object_store
    )
    registry = build_handler_registry(deps)
    if stop is None:
        for signum in (signal.SIGTERM, signal.SIGINT):
            signal.signal(signum, lambda *_: stop_event.set())

    def idle_sleep(seconds: float) -> None:
        # Returns early when stop is set, so shutdown does not sit out a full poll.
        stop_event.wait(seconds)

    try:
        runner.run_forever(registry, stop=stop_event, idle_sleep=idle_sleep)
    finally:
        engine.dispose()
    return 0


if __name__ == "__main__":
    sys.exit(main())

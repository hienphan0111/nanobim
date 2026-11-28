"""Job handler registry. Concrete handlers register here."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

from nanobim_backend.app.ports import ObjectStore
from nanobim_backend.infra.config import Settings
from nanobim_backend.worker.handlers.check_run import make_check_run_handler
from nanobim_backend.worker.handlers.source_scan import make_source_scan_handler
from nanobim_backend.worker.runner import Handler, UnitOfWorkFactory


@dataclass(frozen=True)
class HandlerDeps:
    settings: Settings
    object_store: ObjectStore
    uow_factory: UnitOfWorkFactory


def build_handler_registry(deps: HandlerDeps) -> Mapping[str, Handler]:
    """Job kind -> handler."""
    scan = make_source_scan_handler(deps.settings, deps.object_store, deps.uow_factory)
    return {"source.scan": scan, "check.run": make_check_run_handler(deps.uow_factory)}

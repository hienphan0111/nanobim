"""Job handler registry. Concrete handlers (for example ``source.scan``) register here later."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

from nanobim_backend.app.ports import ObjectStore
from nanobim_backend.infra.config import Settings
from nanobim_backend.worker.runner import Handler, UnitOfWorkFactory


@dataclass(frozen=True)
class HandlerDeps:
    settings: Settings
    object_store: ObjectStore
    uow_factory: UnitOfWorkFactory


def build_handler_registry(deps: HandlerDeps) -> Mapping[str, Handler]:
    """Job kind -> handler. Empty until the first concrete handler lands."""
    return {}

"""Internal job diagnostics: stalled leases, retry exhaustion, reconciliation backlog."""

from __future__ import annotations

from nanobim_backend.app.ports import JobDiagnostics, UnitOfWork

__all__ = ["JobDiagnostics", "job_diagnostics"]


def job_diagnostics(uow: UnitOfWork) -> JobDiagnostics:
    with uow:
        return uow.diagnostics.job_diagnostics()

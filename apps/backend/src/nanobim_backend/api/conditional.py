"""Optimistic-concurrency helpers shared by every versioned mutation route.

Usage in a route: declare ``if_match: str = Depends(require_if_match())`` (missing -> 428),
load the row ``SELECT ... FOR UPDATE`` inside the mutation transaction, then call
``check_precondition(if_match, make_etag(kind, id, row.revision))`` before writing. The row
lock serialises concurrent writers, so the loser re-reads the incremented revision and gets
409 instead of silently overwriting (no lost update). Checking before taking the lock would
reintroduce the race.
"""

from __future__ import annotations

from collections.abc import Callable

from fastapi import Header

from nanobim_backend.app.errors import AppError
from nanobim_backend.app.messages import PRECONDITION_FAILED_STALE, PRECONDITION_REQUIRED
from nanobim_backend.domain.etag import matches


def require_if_match() -> Callable[[str | None], str]:
    """FastAPI dependency factory returning the raw ``If-Match`` header; missing -> 428."""

    def dependency(if_match: str | None = Header(default=None)) -> str:
        if if_match is None:
            raise AppError(428, PRECONDITION_REQUIRED, "If-Match header is required", False)
        return if_match

    return dependency


def check_precondition(if_match: str, current_etag: str) -> None:
    """Raise ``AppError(409)`` unless ``if_match`` is exactly the current strong ETag."""
    if not matches(if_match, current_etag):
        raise AppError(
            409, PRECONDITION_FAILED_STALE, "If-Match does not match current ETag", False
        )


def etag_headers(etag: str) -> dict[str, str]:
    """Headers for a success response, e.g. ``Response(headers=etag_headers(etag))``."""
    return {"ETag": etag}

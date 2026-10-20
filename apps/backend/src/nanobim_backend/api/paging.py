"""Shared ``limit``/``cursor`` query parsing for every list route (PRD 05:21)."""

from __future__ import annotations

from typing import NamedTuple

from fastapi import Query

from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.domain.cursor import CursorBinding, CursorInvalid, decode_cursor

DEFAULT_LIMIT = 50
MIN_LIMIT = 1
MAX_LIMIT = 100


class PageParams(NamedTuple):
    limit: int
    cursor: str | None


def page_params(
    limit: str = Query(default=str(DEFAULT_LIMIT)), cursor: str | None = None
) -> PageParams:
    """Parse ``limit`` (integer 1-100, default 50); bad value -> 400 at ``/query/limit``."""
    try:
        value = int(limit)
    except ValueError:
        raise _bad_limit("type") from None
    if value < MIN_LIMIT:
        raise _bad_limit("minimum")
    if value > MAX_LIMIT:
        raise _bad_limit("maximum")
    return PageParams(value, cursor or None)


def _bad_limit(code: str) -> AppError:
    return AppError(
        400,
        VALIDATION_FAILED,
        "limit must be an integer between 1 and 100",
        False,
        (FieldError("/query/limit", code, "limit must be an integer between 1 and 100"),),
    )


def decode_page_cursor(
    secret: str | bytes, params: PageParams, binding: CursorBinding
) -> tuple[str, ...] | None:
    """Position to resume after, or ``None`` for the first page; bad cursor -> 422."""
    if params.cursor is None:
        return None
    try:
        return decode_cursor(secret, params.cursor, binding)
    except CursorInvalid:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None

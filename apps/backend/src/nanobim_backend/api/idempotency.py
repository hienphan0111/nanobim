"""FastAPI dependency reading the ``Idempotency-Key`` request header."""

from __future__ import annotations

import uuid

from fastapi import Request

from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import VALIDATION_FAILED

HEADER = "Idempotency-Key"


def idempotency_key(request: Request) -> uuid.UUID:
    """Return the header as a UUID; missing or malformed is 400 ``VALIDATION_FAILED``."""
    raw = request.headers.get(HEADER)
    code = "required"
    if raw is not None:
        code = "format"
        try:
            parsed = uuid.UUID(raw)
        except ValueError:
            parsed = None
        # ``format: uuid`` is the hyphenated form only; reject braces, ``urn:uuid:`` and bare hex.
        if parsed is not None and str(parsed) == raw.lower():
            return parsed
    raise AppError(
        400,
        VALIDATION_FAILED,
        "Idempotency-Key header missing or not a UUID",
        False,
        field_errors=(FieldError(f"/header/{HEADER}", code, ""),),
    )

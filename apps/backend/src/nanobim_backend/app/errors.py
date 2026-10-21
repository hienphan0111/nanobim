"""Framework-free application error carrying the stable wire error code."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class FieldError:
    """One field-level problem; ``path`` is an RFC 6901 JSON Pointer."""

    path: str
    code: str
    message: str


class AppError(Exception):
    """Expected failure mapped to ``common.json#/$defs/error`` by the HTTP boundary.

    ``message`` (and ``FieldError.message``) is developer text only; the wire message always
    comes from the message catalog by code (API-7).
    """

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        retryable: bool,
        field_errors: tuple[FieldError, ...] = (),
        details: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.retryable = retryable
        self.field_errors = field_errors
        self.details = details
        self.headers = headers

"""FastAPI exception handlers rendering every failure as ``common.json#/$defs/error``."""

from __future__ import annotations

import logging
import uuid
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.datastructures import MutableHeaders
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from nanobim_backend.app.contracts import json_pointer
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import (
    HTTP_ERROR,
    INTERNAL_ERROR,
    METHOD_NOT_ALLOWED,
    NOT_FOUND,
    VALIDATION_FAILED,
    message_for,
)

CORRELATION_HEADER = "X-Correlation-Id"
_UUID_LENGTH = 36

logger = logging.getLogger(__name__)

_HTTP_CODES = {404: NOT_FOUND, 405: METHOD_NOT_ALLOWED}

_PYDANTIC_FIELD_CODES = {
    "missing": "required",
    "extra_forbidden": "additionalProperties",
    "string_too_short": "minLength",
    "string_too_long": "maxLength",
    "greater_than": "minimum",
    "greater_than_equal": "minimum",
    "less_than": "maximum",
    "less_than_equal": "maximum",
    "string_pattern_mismatch": "pattern",
    "enum": "enum",
    "literal_error": "enum",
}
# A string that is not a number/boolean is a JSON Schema ``type`` failure, not ``format``.
_PYDANTIC_TYPE_PARSING = frozenset(
    {"int_parsing", "float_parsing", "bool_parsing", "decimal_parsing"}
)


def _field_code(pydantic_type: str) -> str:
    if pydantic_type in _PYDANTIC_FIELD_CODES:
        return _PYDANTIC_FIELD_CODES[pydantic_type]
    if pydantic_type.endswith("_type"):
        return "type"
    if pydantic_type in _PYDANTIC_TYPE_PARSING:
        return "type"
    if pydantic_type.endswith("_parsing") or pydantic_type.endswith("_from_number"):
        return "format"
    return "invalid"


def _client_correlation_id(scope: Scope) -> str | None:
    """Return the client's id only if it is the single header and a canonical lowercase UUID."""
    name = CORRELATION_HEADER.lower().encode()
    values = [v for k, v in scope["headers"] if k.lower() == name]
    if len(values) != 1 or len(values[0]) != _UUID_LENGTH:
        return None
    raw = values[0].decode("latin-1")
    try:
        return raw if str(uuid.UUID(raw)) == raw else None
    except ValueError:
        return None


class CorrelationIdMiddleware:
    """Keep a valid client correlation id or assign a fresh one; turn unexpected errors into 500s.

    Catching here (inside Starlette's ServerErrorMiddleware) means the exception is never
    re-raised to the server, so nothing but the logging below ever records it (SEC-10).
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        correlation_id = _client_correlation_id(scope) or str(uuid.uuid4())
        scope.setdefault("state", {})["correlation_id"] = correlation_id
        started = False

        async def send_with_header(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
                MutableHeaders(scope=message)[CORRELATION_HEADER] = correlation_id
            await send(message)

        try:
            await self.app(scope, receive, send_with_header)
        except Exception as exc:
            route = getattr(scope.get("route"), "path", None) or "<unmatched>"
            # Log only class name, ids, route template: never str(exc), traceback or request data.
            logger.error(
                "unhandled exception class=%s correlationId=%s method=%s route=%s",
                type(exc).__name__,
                correlation_id,
                scope.get("method"),
                route,
            )
            if started:
                return
            body = error_body(correlation_id, INTERNAL_ERROR, message_for(INTERNAL_ERROR), False)
            await _render(500, body)(scope, receive, send_with_header)


def _correlation_id(request: Request) -> str:
    value: str | None = getattr(request.state, "correlation_id", None)
    if value is None:
        value = str(uuid.uuid4())
        request.state.correlation_id = value
    return value


def request_correlation_id(request: Request) -> uuid.UUID:
    """The correlation id of this request, as set by ``CorrelationIdMiddleware``."""
    return uuid.UUID(_correlation_id(request))


def error_body(
    correlation_id: str,
    code: str,
    message: str,
    retryable: bool,
    field_errors: tuple[FieldError, ...] = (),
    details: dict[str, Any] | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "code": code,
        "message": message,
        "correlationId": correlation_id,
        "retryable": retryable,
    }
    if field_errors:
        body["fieldErrors"] = [
            {"path": f.path, "code": f.code, "message": message_for(f.code)} for f in field_errors
        ]
    if details:
        body["details"] = details
    return body


def _render(
    status: int, body: dict[str, Any], headers: dict[str, str] | None = None
) -> JSONResponse:
    merged = {k: v for k, v in (headers or {}).items() if k.lower() != CORRELATION_HEADER.lower()}
    merged[CORRELATION_HEADER] = body["correlationId"]
    return JSONResponse(body, status_code=status, headers=merged)


async def _app_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, AppError)
    body = error_body(
        _correlation_id(request),
        exc.code,
        message_for(exc.code),
        exc.retryable,
        exc.field_errors,
        exc.details,
    )
    return _render(exc.status, body, exc.headers)


async def _validation_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, RequestValidationError)
    field_errors = tuple(
        FieldError(
            path=json_pointer(loc[1:] if loc and loc[0] == "body" else loc),
            code=_field_code(str(err["type"])),
            message="",
        )
        for err in exc.errors()
        for loc in [err["loc"]]
    )
    body = error_body(
        _correlation_id(request),
        VALIDATION_FAILED,
        message_for(VALIDATION_FAILED),
        False,
        field_errors,
    )
    return _render(400, body)


async def _http_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, StarletteHTTPException)
    code = _HTTP_CODES.get(exc.status_code, HTTP_ERROR)
    body = error_body(_correlation_id(request), code, message_for(code), False)
    return _render(exc.status_code, body, dict(exc.headers or {}))


def install_error_handling(app: FastAPI) -> None:
    app.add_middleware(CorrelationIdMiddleware)
    app.add_exception_handler(AppError, _app_error)
    app.add_exception_handler(RequestValidationError, _validation_error)
    app.add_exception_handler(StarletteHTTPException, _http_error)

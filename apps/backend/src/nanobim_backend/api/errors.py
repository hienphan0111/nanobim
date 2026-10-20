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

from nanobim_backend.api.contracts import json_pointer
from nanobim_backend.app.errors import AppError, FieldError

CORRELATION_HEADER = "X-Correlation-Id"
VALIDATION_FAILED = "VALIDATION_FAILED"
INTERNAL_ERROR = "INTERNAL_ERROR"

logger = logging.getLogger(__name__)

_HTTP_CODES = {404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED"}


class CorrelationIdMiddleware:
    """Assign a fresh server-generated id per request; client-supplied ids are ignored."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        correlation_id = str(uuid.uuid4())
        scope.setdefault("state", {})["correlation_id"] = correlation_id

        async def send_with_header(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                if CORRELATION_HEADER not in headers:
                    headers[CORRELATION_HEADER] = correlation_id
            await send(message)

        await self.app(scope, receive, send_with_header)


def _correlation_id(request: Request) -> str:
    value: str | None = getattr(request.state, "correlation_id", None)
    if value is None:
        value = str(uuid.uuid4())
        request.state.correlation_id = value
    return value


def error_body(
    request: Request,
    code: str,
    message: str,
    retryable: bool,
    field_errors: tuple[FieldError, ...] = (),
    details: dict[str, Any] | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "code": code,
        "message": message,
        "correlationId": _correlation_id(request),
        "retryable": retryable,
    }
    if field_errors:
        body["fieldErrors"] = [
            {"path": f.path, "code": f.code, "message": f.message} for f in field_errors
        ]
    if details:
        body["details"] = details
    return body


def _render(request: Request, status: int, body: dict[str, Any]) -> JSONResponse:
    return JSONResponse(
        body, status_code=status, headers={CORRELATION_HEADER: body["correlationId"]}
    )


async def _app_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, AppError)
    body = error_body(request, exc.code, exc.message, exc.retryable, exc.field_errors, exc.details)
    return _render(request, exc.status, body)


async def _validation_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, RequestValidationError)
    field_errors = tuple(
        FieldError(
            path=json_pointer(loc[1:] if loc and loc[0] == "body" else loc),
            code=str(err["type"]).upper(),
            message=str(err["msg"]),
        )
        for err in exc.errors()
        for loc in [err["loc"]]
    )
    body = error_body(request, VALIDATION_FAILED, "Request validation failed", False, field_errors)
    return _render(request, 400, body)


async def _http_error(request: Request, exc: Exception) -> JSONResponse:
    assert isinstance(exc, StarletteHTTPException)
    code = _HTTP_CODES.get(exc.status_code, "HTTP_ERROR")
    body = error_body(request, code, "Request could not be served", False)
    return _render(request, exc.status_code, body)


async def _unhandled(request: Request, exc: Exception) -> JSONResponse:
    body = error_body(request, INTERNAL_ERROR, "Internal server error", False)
    logger.error(
        "unhandled exception correlationId=%s",
        body["correlationId"],
        exc_info=(type(exc), exc, exc.__traceback__),
    )
    return _render(request, 500, body)


def install_error_handling(app: FastAPI) -> None:
    app.add_middleware(CorrelationIdMiddleware)
    app.add_exception_handler(AppError, _app_error)
    app.add_exception_handler(RequestValidationError, _validation_error)
    app.add_exception_handler(StarletteHTTPException, _http_error)
    app.add_exception_handler(Exception, _unhandled)

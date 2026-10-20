"""Idempotency-Key store: replay the first 2xx result of a mutation for the same key and body."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from nanobim_backend.app.errors import AppError
from nanobim_backend.app.messages import IDEMPOTENCY_CONFLICT, IDEMPOTENCY_IN_PROGRESS

# Only these response headers are replayed (ETag/Location per the contract).
STORED_HEADERS = {"etag": "ETag", "location": "Location"}
LOCK_NOT_AVAILABLE = "55P03"


@dataclass(frozen=True)
class IdempotencyScope:
    """Key namespace (tenant + actor + operationId) plus the path parameters that are hashed."""

    tenant_id: str
    actor_id: str
    operation_id: str
    path_params: Mapping[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class StoredResponse:
    status_code: int
    body: Any
    headers: Mapping[str, str] = field(default_factory=dict)


def canonical_json(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def request_hash(request_body: Any, path_params: Mapping[str, str]) -> bytes:
    return hashlib.sha256(
        canonical_json({"body": request_body, "path": dict(path_params)})
    ).digest()


def _stored_headers(headers: Mapping[str, str]) -> dict[str, str]:
    return {STORED_HEADERS[k.lower()]: v for k, v in headers.items() if k.lower() in STORED_HEADERS}


_CLAIM = text(
    """
    INSERT INTO idempotency_records
        (tenant_id, actor_id, operation_id, idem_key, request_hash, expires_at)
    VALUES (:tenant, :actor, :operation, :key, :hash, :expires)
    ON CONFLICT (tenant_id, actor_id, operation_id, idem_key) DO UPDATE
        SET request_hash = EXCLUDED.request_hash, status_code = NULL, response_body = NULL,
            response_headers = NULL, created_at = now(), expires_at = EXCLUDED.expires_at
        WHERE idempotency_records.expires_at <= :now
    RETURNING 1
    """
)
_LOAD = text(
    """
    SELECT request_hash, status_code, response_body, response_headers FROM idempotency_records
    WHERE tenant_id = :tenant AND actor_id = :actor AND operation_id = :operation
      AND idem_key = :key
    """
)
_STORE = text(
    """
    UPDATE idempotency_records
    SET status_code = :status, response_body = CAST(:body AS jsonb),
        response_headers = CAST(:headers AS jsonb)
    WHERE tenant_id = :tenant AND actor_id = :actor AND operation_id = :operation
      AND idem_key = :key
    """
)
_RELEASE = text(
    """
    DELETE FROM idempotency_records
    WHERE tenant_id = :tenant AND actor_id = :actor AND operation_id = :operation
      AND idem_key = :key
    """
)
_PURGE = text("DELETE FROM idempotency_records WHERE expires_at <= :now")


def _claim(
    session: Session, params: dict[str, Any], now: datetime, lock_timeout_seconds: float
) -> bool:
    """Insert the placeholder; blocks (bounded) while another transaction holds the same key."""
    previous: str = session.execute(text("SELECT current_setting('lock_timeout')")).scalar_one()
    session.execute(
        text("SELECT set_config('lock_timeout', :v, true)"),
        {"v": f"{int(lock_timeout_seconds * 1000)}ms"},
    )
    try:
        claimed = session.execute(_CLAIM, {**params, "now": now}).first() is not None
    except OperationalError as exc:
        if getattr(exc.orig, "sqlstate", None) == LOCK_NOT_AVAILABLE:
            raise AppError(
                409, IDEMPOTENCY_IN_PROGRESS, "Duplicate request still in progress", True
            ) from exc
        raise
    session.execute(text("SELECT set_config('lock_timeout', :v, true)"), {"v": previous})
    return claimed


def run_idempotent(
    session: Session,
    scope: IdempotencyScope,
    key: Any,
    request_body: Any,
    execute: Callable[[], StoredResponse],
    *,
    retention: timedelta = timedelta(days=7),
    lock_timeout_seconds: float = 10.0,
    now: datetime | None = None,
) -> StoredResponse:
    """Run ``execute`` at most once per (tenant, actor, operation, key) and commit with it.

    ``execute`` must perform its writes on ``session``. A non-2xx result or an exception
    removes the placeholder so the key stays reusable.
    """
    current = now or datetime.now(UTC)
    digest = request_hash(request_body, scope.path_params)
    params: dict[str, Any] = {
        "tenant": scope.tenant_id,
        "actor": scope.actor_id,
        "operation": scope.operation_id,
        "key": key,
        "hash": digest,
        "expires": current + retention,
    }
    try:
        if not _claim(session, params, current, lock_timeout_seconds):
            row = session.execute(_LOAD, params).one()
            if bytes(row.request_hash) != digest:
                raise AppError(409, IDEMPOTENCY_CONFLICT, "Idempotency key reused", False)
            session.rollback()
            return StoredResponse(row.status_code, row.response_body, row.response_headers or {})
        result = execute()
        if not 200 <= result.status_code < 300:
            session.execute(_RELEASE, params)
            session.commit()
            return result
        result = StoredResponse(result.status_code, result.body, _stored_headers(result.headers))
        session.execute(
            _STORE,
            {
                **params,
                "status": result.status_code,
                "body": json.dumps(result.body),
                "headers": json.dumps(dict(result.headers)),
            },
        )
        session.commit()
        return result
    except BaseException:
        session.rollback()
        raise


def purge_expired(session: Session, now: datetime) -> int:
    """Delete records whose ``expires_at`` has passed; returns the number removed."""
    deleted: int = session.execute(_PURGE, {"now": now}).rowcount  # type: ignore[attr-defined]
    session.commit()
    return deleted

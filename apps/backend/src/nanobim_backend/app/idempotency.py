"""Idempotency-Key store: replay a committed mutation result for the same key and body."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from nanobim_backend.app.errors import AppError
from nanobim_backend.app.messages import IDEMPOTENCY_CONFLICT, IDEMPOTENCY_IN_PROGRESS
from nanobim_backend.app.ports import IdempotencyRecordKey, LockTimeout, UnitOfWork

# Only these response headers are replayed (ETag/Location per the contract).
STORED_HEADERS = {"etag": "ETag", "location": "Location"}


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
    # A non-2xx result that must still commit with its writes (a terminal state change).
    commit: bool = False


def canonical_json(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def request_hash(request_body: Any, path_params: Mapping[str, str]) -> bytes:
    return hashlib.sha256(
        canonical_json({"body": request_body, "path": dict(path_params)})
    ).digest()


def _stored_headers(headers: Mapping[str, str]) -> dict[str, str]:
    return {STORED_HEADERS[k.lower()]: v for k, v in headers.items() if k.lower() in STORED_HEADERS}


def run_idempotent(
    uow: UnitOfWork,
    scope: IdempotencyScope,
    key: uuid.UUID,
    request_body: Any,
    execute: Callable[[], StoredResponse],
    *,
    retention: timedelta = timedelta(days=7),
    lock_timeout_seconds: float = 10.0,
    now: datetime | None = None,
    on_replay: Callable[[StoredResponse], StoredResponse] | None = None,
) -> StoredResponse:
    """Run ``execute`` at most once per (tenant, actor, operation, key) and commit with it.

    ``execute`` must perform its writes in ``uow``. An exception or a non-2xx result without
    ``commit=True`` rolls back the placeholder together with those writes, so the key stays
    reusable. Explicitly committed terminal errors are stored and replayed like 2xx results.

    ``on_replay`` (default ``None``: replay the stored record untouched) turns a same-hash replay
    into a new write: it receives the stored response, runs inside the open transaction and its
    result is returned with its writes committed. The stored record is not rewritten; an
    exception rolls its writes back and leaves the stored record in place.
    """
    current = now or datetime.now(UTC)
    digest = request_hash(request_body, scope.path_params)
    record = IdempotencyRecordKey(scope.tenant_id, scope.actor_id, scope.operation_id, key)
    with uow:
        try:
            claimed = uow.idempotency.reserve(
                record, digest, current + retention, current, lock_timeout_seconds
            )
        except LockTimeout as exc:
            raise AppError(
                409, IDEMPOTENCY_IN_PROGRESS, "Duplicate request still in progress", True
            ) from exc
        if not claimed:
            stored = uow.idempotency.load(record)
            if stored.request_hash != digest:
                raise AppError(409, IDEMPOTENCY_CONFLICT, "Idempotency key reused", False)
            replayed = StoredResponse(
                stored.status_code or 0, stored.response_body, stored.response_headers
            )
            if on_replay is None:
                uow.rollback()
                return replayed
            return on_replay(replayed)
        result = execute()
        if not 200 <= result.status_code < 300 and not result.commit:
            uow.rollback()
            return result
        result = StoredResponse(result.status_code, result.body, _stored_headers(result.headers))
        uow.idempotency.store(record, result.status_code, result.body, result.headers)
        return result


def purge_expired(uow: UnitOfWork, limit: int) -> int:
    """Delete one batch (at most ``limit``) of expired records in one transaction."""
    with uow:
        return uow.idempotency.purge(limit)

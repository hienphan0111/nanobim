"""SQL access for the ``idempotency_records`` table."""

from __future__ import annotations

import json
from collections.abc import Mapping
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import IdempotencyRecord, IdempotencyRecordKey, LockTimeout

LOCK_NOT_AVAILABLE = "55P03"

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
_PURGE = text(
    """
    DELETE FROM idempotency_records
    WHERE ctid IN (
        SELECT ctid FROM idempotency_records
        WHERE expires_at <= now()
        LIMIT :limit
        FOR UPDATE SKIP LOCKED
    )
    """
)


def _key_params(record: IdempotencyRecordKey) -> dict[str, object]:
    return {
        "tenant": record.tenant_id,
        "actor": record.actor_id,
        "operation": record.operation_id,
        "key": record.key,
    }


class SqlIdempotencyRepository:
    """Implements ``IdempotencyRepository``; maps driver lock errors to ``LockTimeout``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def reserve(
        self,
        record: IdempotencyRecordKey,
        request_hash: bytes,
        expires_at: datetime,
        now: datetime,
        lock_timeout_seconds: float,
    ) -> bool:
        session = self._session
        previous: str = session.execute(text("SELECT current_setting('lock_timeout')")).scalar_one()
        session.execute(
            text("SELECT set_config('lock_timeout', :v, true)"),
            # 0 would mean "wait forever" in PostgreSQL, so never round below 1 ms.
            {"v": f"{max(1, round(lock_timeout_seconds * 1000))}ms"},
        )
        try:
            claimed = (
                session.execute(
                    _CLAIM,
                    {
                        **_key_params(record),
                        "hash": request_hash,
                        "expires": expires_at,
                        "now": now,
                    },
                ).first()
                is not None
            )
        except OperationalError as exc:
            if getattr(exc.orig, "sqlstate", None) == LOCK_NOT_AVAILABLE:
                raise LockTimeout(str(exc)) from exc
            raise
        session.execute(text("SELECT set_config('lock_timeout', :v, true)"), {"v": previous})
        return claimed

    def load(self, record: IdempotencyRecordKey) -> IdempotencyRecord:
        row = self._session.execute(_LOAD, _key_params(record)).one()
        return IdempotencyRecord(
            bytes(row.request_hash), row.status_code, row.response_body, row.response_headers or {}
        )

    def store(
        self,
        record: IdempotencyRecordKey,
        status_code: int,
        body: object,
        headers: Mapping[str, str],
    ) -> None:
        self._session.execute(
            _STORE,
            {
                **_key_params(record),
                "status": status_code,
                "body": json.dumps(body),
                "headers": json.dumps(dict(headers)),
            },
        )

    def purge(self, limit: int) -> int:
        # Expiry uses the database clock so worker clock skew cannot purge a record early.
        # Textual DELETE returns a CursorResult; Session.execute types it as base Result.
        deleted: int = self._session.execute(_PURGE, {"limit": limit}).rowcount  # type: ignore[attr-defined]
        return deleted

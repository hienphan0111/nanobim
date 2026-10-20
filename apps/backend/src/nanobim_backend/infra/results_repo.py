"""SQL for the job row lock and clock used by staging cleanup."""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import JobResultState

_LOCK = text("SELECT state, fencing_token, result_object_key FROM jobs WHERE id = :job FOR UPDATE")
_NOW = text("SELECT clock_timestamp()")


class SqlResultRepository:
    """Implements ``ResultRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def lock_job(self, job_id: uuid.UUID) -> JobResultState | None:
        row = self._session.execute(_LOCK, {"job": job_id}).mappings().first()
        if row is None:
            return None
        return JobResultState(row["state"], row["fencing_token"], row["result_object_key"])

    def database_now(self) -> datetime:
        value: datetime = self._session.execute(_NOW).scalar_one()
        return value

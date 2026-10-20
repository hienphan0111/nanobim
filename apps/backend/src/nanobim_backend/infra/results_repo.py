"""SQL for published-result lookups used by staging cleanup."""

from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

_PUBLISHED_KEYS = text("SELECT result_object_key FROM jobs WHERE result_object_key = ANY(:keys)")
_NOW = text("SELECT clock_timestamp()")


class SqlResultRepository:
    """Implements ``ResultRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def published_keys(self, keys: Iterable[str]) -> set[str]:
        wanted = list(keys)
        if not wanted:
            return set()
        found: set[str] = set(self._session.execute(_PUBLISHED_KEYS, {"keys": wanted}).scalars())
        return found

    def database_now(self) -> datetime:
        value: datetime = self._session.execute(_NOW).scalar_one()
        return value

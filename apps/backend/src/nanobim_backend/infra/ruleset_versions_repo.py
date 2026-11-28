"""SQL access for the system ruleset versions (read-only, not tenant-scoped)."""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import RulesetVersionPage, RulesetVersionRow

_FIELDS = "id, ruleset_id, version, title, source, rules, created_at"


class SqlRulesetVersionRepository:
    """Implements ``RulesetVersionRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def list(self, after: tuple[datetime, uuid.UUID] | None, limit: int) -> RulesetVersionPage:
        sql = f"SELECT {_FIELDS} FROM ruleset_versions"
        params: dict[str, object] = {"limit": limit + 1}
        if after is not None:
            sql += " WHERE (created_at, id) < (:after_created, :after_id)"
            params["after_created"], params["after_id"] = after
        sql += " ORDER BY created_at DESC, id DESC LIMIT :limit"
        found = self._session.execute(text(sql), params).all()
        page = found[:limit]
        rows = tuple(
            RulesetVersionRow(
                r.id, r.ruleset_id, r.version, r.title, r.source, r.rules, r.created_at
            )
            for r in page
        )
        next_position = (page[-1].created_at, page[-1].id) if len(found) > limit else None
        return RulesetVersionPage(rows=rows, next_position=next_position)

    def get(self, ruleset_version_id: uuid.UUID) -> RulesetVersionRow | None:
        r = self._session.execute(
            text(f"SELECT {_FIELDS} FROM ruleset_versions WHERE id = :id"),
            {"id": ruleset_version_id},
        ).one_or_none()
        if r is None:
            return None
        return RulesetVersionRow(
            r.id, r.ruleset_id, r.version, r.title, r.source, r.rules, r.created_at
        )

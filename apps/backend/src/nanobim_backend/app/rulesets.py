"""System ruleset versions: list (read-only) and the public projection."""

from __future__ import annotations

import uuid
from datetime import datetime

from nanobim_backend.app.ports import RulesetVersionPage, RulesetVersionRow, UnitOfWork


def list_ruleset_versions(
    uow: UnitOfWork, after: tuple[datetime, uuid.UUID] | None, limit: int
) -> RulesetVersionPage:
    with uow:
        return uow.ruleset_versions.list(after, limit)


def to_public_ruleset_version(row: RulesetVersionRow) -> dict[str, object]:
    """Project a row to exactly the ``ruleset-version.json`` properties."""
    return {
        "id": str(row.id),
        "rulesetId": row.ruleset_id,
        "version": row.version,
        "title": row.title,
        "source": row.source,
        "rules": row.rules,
    }

"""SQL access for immutable project config versions."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence

from sqlalchemy import RowMapping, bindparam, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import ProjectConfigRow

_COLUMNS = 'id, project_id, sequence, "values", effective_hash, reason, created_by, created_at'
_HEAD = text(
    f"SELECT {_COLUMNS} FROM project_config_versions "
    "WHERE tenant_id = :tenant AND project_id = :project ORDER BY sequence DESC LIMIT 1"
)
_INSERT = text(
    'INSERT INTO project_config_versions (tenant_id, project_id, id, sequence, "values", '
    "effective_hash, reason, created_by) "
    "VALUES (:tenant, :project, :id, :sequence, :values, :hash, :reason, :created_by) "
    f"RETURNING {_COLUMNS}"
).bindparams(bindparam("values", type_=JSONB))


def _row(r: RowMapping) -> ProjectConfigRow:
    return ProjectConfigRow(**r)


class SqlProjectConfigRepository:
    """Implements ``ProjectConfigRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def head(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectConfigRow | None:
        found = (
            self._session.execute(_HEAD, {"tenant": tenant_id, "project": project_id})
            .mappings()
            .one_or_none()
        )
        return None if found is None else _row(found)

    def insert(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        *,
        sequence: int,
        values: Sequence[Mapping[str, object]],
        effective_hash: str,
        reason: str,
        created_by: uuid.UUID,
    ) -> ProjectConfigRow:
        params = {
            "tenant": tenant_id,
            "project": project_id,
            "id": uuid.uuid4(),
            "sequence": sequence,
            "values": [dict(v) for v in values],
            "hash": effective_hash,
            "reason": reason,
            "created_by": created_by,
        }
        return _row(self._session.execute(_INSERT, params).mappings().one())

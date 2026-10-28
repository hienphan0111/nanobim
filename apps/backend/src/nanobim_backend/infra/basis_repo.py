"""SQL access for project basis versions and their approval records."""

from __future__ import annotations

import uuid
from collections.abc import Sequence

from sqlalchemy import RowMapping, bindparam, text
from sqlalchemy.dialects.postgresql import ARRAY, UUID
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import ActiveReferenceSource, ApprovalRecordRow, BasisVersionRow

_COLUMNS = (
    "id, tenant_id, project_id, sequence, source_revision_ids, assumptions, effective_date, "
    "created_by, created_at, state, revision, updated_at"
)
_SCOPE = "tenant_id = :tenant AND project_id = :project"
_INSERT = text(
    f"INSERT INTO basis_versions ({_COLUMNS}) VALUES (:id, :tenant_id, :project_id, :sequence, "
    ":source_revision_ids, :assumptions, :effective_date, :created_by, :created_at, :state, "
    ":revision, :updated_at)"
).bindparams(bindparam("source_revision_ids", type_=ARRAY(UUID(as_uuid=True))))
_NEXT = text(f"SELECT COALESCE(max(sequence), 0) + 1 FROM basis_versions WHERE {_SCOPE}")
_LIST = text(
    f"SELECT {_COLUMNS} FROM basis_versions WHERE {_SCOPE} "
    "AND (CAST(:after AS integer) IS NULL OR sequence < CAST(:after AS integer)) "
    "ORDER BY sequence DESC LIMIT :limit"
)
_LOCK_ACTIVE = text(
    "SELECT id, source_revision_id FROM project_references WHERE "
    f"{_SCOPE} AND state = 'APPROVED_ACTIVE' AND source_revision_id = ANY(:sources) "
    "ORDER BY id FOR SHARE"
).bindparams(bindparam("sources", type_=ARRAY(UUID(as_uuid=True))))
_INSERT_APPROVAL = text(
    "INSERT INTO basis_approval_records (id, tenant_id, project_id, resource_id, revision_id, "
    "decision, note, actor_id, created_at) VALUES (:id, :tenant_id, :project_id, :resource_id, "
    ":revision_id, :decision, :note, :actor_id, :created_at)"
)
_LOCK = text(f"SELECT {_COLUMNS} FROM basis_versions WHERE {_SCOPE} AND id = :id FOR UPDATE")
_LOCK_CURRENT = text(
    f"SELECT {_COLUMNS} FROM basis_versions WHERE {_SCOPE} AND state = 'APPROVED_ACTIVE' FOR UPDATE"
)
_SET_STATE = text(
    "UPDATE basis_versions SET state = :state, revision = revision + 1, updated_at = now() "
    f"WHERE {_SCOPE} AND id = :id AND revision = :revision RETURNING {_COLUMNS}"
)


def _row(r: RowMapping) -> BasisVersionRow:
    return BasisVersionRow(**r)


class SqlBasisRepository:
    """Implements ``BasisRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert(self, row: BasisVersionRow) -> None:
        self._session.execute(_INSERT, vars(row))

    def next_sequence(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> int:
        value: int = self._session.execute(
            _NEXT, {"tenant": tenant_id, "project": project_id}
        ).scalar_one()
        return value

    def list_page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        after_sequence: int | None,
        limit: int,
    ) -> list[BasisVersionRow]:
        rows = self._session.execute(
            _LIST,
            {"tenant": tenant_id, "project": project_id, "after": after_sequence, "limit": limit},
        ).mappings()
        return [_row(r) for r in rows]

    def lock_active_references_for_sources(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        source_revision_ids: Sequence[uuid.UUID],
    ) -> list[ActiveReferenceSource]:
        rows = self._session.execute(
            _LOCK_ACTIVE,
            {"tenant": tenant_id, "project": project_id, "sources": list(source_revision_ids)},
        ).all()
        return [ActiveReferenceSource(r.id, r.source_revision_id) for r in rows]

    def insert_approval_record(self, row: ApprovalRecordRow) -> None:
        self._session.execute(_INSERT_APPROVAL, vars(row))

    def lock(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, basis_id: uuid.UUID
    ) -> BasisVersionRow | None:
        r = (
            self._session.execute(
                _LOCK, {"tenant": tenant_id, "project": project_id, "id": basis_id}
            )
            .mappings()
            .first()
        )
        return None if r is None else _row(r)

    def lock_active(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> BasisVersionRow | None:
        r = (
            self._session.execute(_LOCK_CURRENT, {"tenant": tenant_id, "project": project_id})
            .mappings()
            .first()
        )
        return None if r is None else _row(r)

    def set_state(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        basis_id: uuid.UUID,
        expected_revision: int,
        state: str,
    ) -> BasisVersionRow | None:
        r = (
            self._session.execute(
                _SET_STATE,
                {
                    "tenant": tenant_id,
                    "project": project_id,
                    "id": basis_id,
                    "revision": expected_revision,
                    "state": state,
                },
            )
            .mappings()
            .first()
        )
        return None if r is None else _row(r)

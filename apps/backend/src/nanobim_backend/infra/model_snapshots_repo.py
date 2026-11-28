"""SQL access for model snapshots and their pages."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from dataclasses import fields as dc_fields
from datetime import datetime

from sqlalchemy import bindparam, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import ModelSnapshotPageRow, ModelSnapshotRow

_COLUMNS = ", ".join(f.name for f in dc_fields(ModelSnapshotRow))
_PAGE_COLUMNS = ", ".join(f.name for f in dc_fields(ModelSnapshotPageRow))
_JSON = JSONB(none_as_null=True)
_INSERT = text(
    f"INSERT INTO model_snapshots ({_COLUMNS}) VALUES ("
    + ", ".join(f":{f.name}" for f in dc_fields(ModelSnapshotRow))
    + ")"
).bindparams(*(bindparam(n, type_=_JSON) for n in ("scope", "fields", "coverage")))
_GET = (
    f"SELECT {_COLUMNS} FROM model_snapshots "
    "WHERE tenant_id = :tenant AND project_id = :project AND id = :id"
)
_INSERT_PAGE = text(
    f"INSERT INTO model_snapshot_pages ({_PAGE_COLUMNS}) VALUES ("
    + ", ".join(f":{f.name}" for f in dc_fields(ModelSnapshotPageRow))
    + ")"
).bindparams(bindparam("elements", type_=_JSON))
_PAGE_WHERE = (
    "FROM model_snapshot_pages WHERE tenant_id = :tenant AND project_id = :project "
    "AND snapshot_id = :id"
)
_GET_PAGE = text(f"SELECT {_PAGE_COLUMNS} {_PAGE_WHERE} AND page_index = :idx")
_ITER_PAGES = text(f"SELECT {_PAGE_COLUMNS} {_PAGE_WHERE} ORDER BY page_index")
_SUMMARY = text(f"SELECT count(*), COALESCE(sum(element_count), 0) {_PAGE_WHERE}")
_COMPLETE = text(
    "UPDATE model_snapshots SET state = :state, content_sha256 = :sha, completed_at = :at "
    "WHERE tenant_id = :tenant AND project_id = :project AND id = :id"
)
_DELETE = text(
    "DELETE FROM model_snapshots WHERE id IN ("
    "SELECT id FROM model_snapshots WHERE state = 'RECEIVING' AND created_at < :cutoff "
    "ORDER BY created_at LIMIT :limit FOR UPDATE SKIP LOCKED) RETURNING id"
)


def _snapshot(r: object) -> ModelSnapshotRow:
    return ModelSnapshotRow(**{f.name: getattr(r, f.name) for f in dc_fields(ModelSnapshotRow)})


def _page(r: object) -> ModelSnapshotPageRow:
    return ModelSnapshotPageRow(
        **{f.name: getattr(r, f.name) for f in dc_fields(ModelSnapshotPageRow)}
    )


class SqlModelSnapshotRepository:
    """Implements ``ModelSnapshotRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert(self, row: ModelSnapshotRow) -> None:
        self._session.execute(_INSERT, vars(row))

    def _select(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID, suffix: str
    ) -> ModelSnapshotRow | None:
        r = self._session.execute(
            text(_GET + suffix), {"tenant": tenant_id, "project": project_id, "id": snapshot_id}
        ).one_or_none()
        return None if r is None else _snapshot(r)

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> ModelSnapshotRow | None:
        return self._select(tenant_id, project_id, snapshot_id, "")

    def lock_for_update(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> ModelSnapshotRow | None:
        return self._select(tenant_id, project_id, snapshot_id, " FOR UPDATE")

    def lock_shared(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> ModelSnapshotRow | None:
        return self._select(tenant_id, project_id, snapshot_id, " FOR SHARE")

    def get_page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        snapshot_id: uuid.UUID,
        page_index: int,
    ) -> ModelSnapshotPageRow | None:
        r = self._session.execute(
            _GET_PAGE,
            {"tenant": tenant_id, "project": project_id, "id": snapshot_id, "idx": page_index},
        ).one_or_none()
        return None if r is None else _page(r)

    def insert_page(self, row: ModelSnapshotPageRow) -> None:
        self._session.execute(_INSERT_PAGE, vars(row))

    def page_summary(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> tuple[int, int]:
        r = self._session.execute(
            _SUMMARY, {"tenant": tenant_id, "project": project_id, "id": snapshot_id}
        ).one()
        return int(r[0]), int(r[1])

    def iter_pages(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> Iterator[ModelSnapshotPageRow]:
        # The ``yield_per`` execution option opens a server-side cursor; ``Result.yield_per``
        # alone would still buffer every page client-side.
        result = self._session.execute(
            _ITER_PAGES,
            {"tenant": tenant_id, "project": project_id, "id": snapshot_id},
            execution_options={"yield_per": 1},
        )
        for r in result:
            yield _page(r)

    def complete(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        snapshot_id: uuid.UUID,
        state: str,
        content_sha256: str,
        completed_at: datetime,
    ) -> None:
        self._session.execute(
            _COMPLETE,
            {
                "tenant": tenant_id,
                "project": project_id,
                "id": snapshot_id,
                "state": state,
                "sha": content_sha256,
                "at": completed_at,
            },
        )

    def delete_receiving_older_than(self, cutoff: datetime, limit: int) -> int:
        return len(self._session.execute(_DELETE, {"cutoff": cutoff, "limit": limit}).all())

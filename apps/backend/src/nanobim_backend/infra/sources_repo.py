"""SQL access for upload intents, source assets and source revisions."""

from __future__ import annotations

import json
import uuid
from collections.abc import Mapping
from datetime import datetime
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import SourceAssetRow, SourceRevisionRow, UploadIntentRow

_INTENT = (
    "id, tenant_id, project_id, created_by, purpose, file_name, mime_type, size_bytes, sha256, "
    "object_key, state, expires_at, created_at, finalized_at"
)
_REVISION = (
    "id, tenant_id, project_id, asset_id, number, sha256, size_bytes, object_key, state, "
    "reject_reason, detected_type, page_manifest, revision, created_at, updated_at"
)
_INSERT_INTENT = text(
    f"INSERT INTO upload_intents ({_INTENT}) VALUES (:id, :tenant_id, :project_id, :created_by, "
    ":purpose, :file_name, :mime_type, :size_bytes, :sha256, :object_key, :state, :expires_at, "
    ":created_at, :finalized_at)"
)
_LOCK_INTENT = text(
    f"SELECT {_INTENT} FROM upload_intents "
    "WHERE tenant_id = :tenant AND project_id = :project AND id = :id FOR UPDATE"
)
_MARK_INTENT = text(
    "UPDATE upload_intents SET state = :state, finalized_at = :finalized_at WHERE id = :id"
)
_INSERT_ASSET = text(
    "INSERT INTO source_assets (id, tenant_id, project_id, kind, original_name, created_by, "
    "created_at, upload_id) VALUES (:id, :tenant_id, :project_id, :kind, :original_name, "
    ":created_by, :created_at, :upload_id)"
)
_INSERT_REVISION = text(
    f"INSERT INTO source_revisions ({_REVISION}) VALUES (:id, :tenant_id, :project_id, "
    ":asset_id, :number, :sha256, :size_bytes, :object_key, :state, :reject_reason, "
    ":detected_type, CAST(:page_manifest AS jsonb), :revision, :created_at, :updated_at)"
)
_GET_REVISION = text(
    f"SELECT {_REVISION} FROM source_revisions "
    "WHERE tenant_id = :tenant AND project_id = :project AND id = :id"
)
_GET_INTENT_OF_REVISION = text(
    "SELECT " + ", ".join(f"i.{c}" for c in _INTENT.split(", ")) + " FROM source_revisions r "
    "JOIN source_assets a ON a.tenant_id = r.tenant_id AND a.project_id = r.project_id "
    "AND a.id = r.asset_id "
    "JOIN upload_intents i ON i.tenant_id = a.tenant_id AND i.project_id = a.project_id "
    "AND i.id = a.upload_id "
    "WHERE r.tenant_id = :tenant AND r.project_id = :project AND r.id = :id"
)
_LOCK_REVISION = text(f"{_GET_REVISION.text} FOR UPDATE")
_SHARE_REVISION = text(f"{_GET_REVISION.text} FOR SHARE")
_SET_STATE = text(
    "UPDATE source_revisions SET state = :state, reject_reason = :reject_reason, "
    "detected_type = :detected_type, page_manifest = CAST(:page_manifest AS jsonb), "
    "revision = revision + 1, updated_at = now() WHERE id = :id AND revision = :expected "
    "RETURNING id"
)
_ASSET = "id, tenant_id, project_id, kind, original_name, created_by, created_at, upload_id"
_LOCK_ASSET_HEAD = text(
    "SELECT "
    + ", ".join(f"a.{c} AS a_{c}" for c in _ASSET.split(", "))
    + ", "
    + ", ".join(f"r.{c}" for c in _REVISION.split(", "))
    + " FROM source_assets a JOIN source_revisions r ON r.tenant_id = a.tenant_id "
    "AND r.project_id = a.project_id AND r.asset_id = a.id "
    "WHERE a.tenant_id = :tenant AND a.project_id = :project AND a.id = :id "
    "ORDER BY r.number DESC LIMIT 1 FOR SHARE OF r"
)
_EXPIRED = text(
    f"SELECT {_INTENT} FROM upload_intents WHERE state = 'PENDING' AND expires_at <= :now "
    "ORDER BY expires_at, id LIMIT :limit FOR UPDATE SKIP LOCKED"
)


def _intent(r: Any) -> UploadIntentRow:
    return UploadIntentRow(**{k: getattr(r, k) for k in _INTENT.split(", ")})


def _revision(r: Any) -> SourceRevisionRow:
    values = {k: getattr(r, k) for k in _REVISION.split(", ")}
    if values["page_manifest"] is not None:
        values["page_manifest"] = dict(values["page_manifest"])
    return SourceRevisionRow(**values)


def _dump(manifest: Mapping[str, object] | None) -> str | None:
    return None if manifest is None else json.dumps(manifest)


class SqlSourcesRepository:
    def __init__(self, session: Session) -> None:
        self._session = session

    def insert_intent(self, intent: UploadIntentRow) -> None:
        self._session.execute(_INSERT_INTENT, vars(intent))

    def lock_intent(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, upload_id: uuid.UUID
    ) -> UploadIntentRow | None:
        r = self._session.execute(
            _LOCK_INTENT, {"tenant": tenant_id, "project": project_id, "id": upload_id}
        ).one_or_none()
        return None if r is None else _intent(r)

    def mark_intent(self, upload_id: uuid.UUID, state: str, finalized_at: datetime | None) -> None:
        self._session.execute(
            _MARK_INTENT, {"id": upload_id, "state": state, "finalized_at": finalized_at}
        )

    def insert_asset_with_revision(
        self, asset: SourceAssetRow, revision: SourceRevisionRow
    ) -> None:
        self._session.execute(_INSERT_ASSET, vars(asset))
        self._session.execute(
            _INSERT_REVISION,
            {**vars(revision), "page_manifest": _dump(revision.page_manifest)},
        )

    def get_source_revision(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> SourceRevisionRow | None:
        r = self._session.execute(
            _GET_REVISION, {"tenant": tenant_id, "project": project_id, "id": revision_id}
        ).one_or_none()
        return None if r is None else _revision(r)

    def get_intent_of_revision(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> UploadIntentRow | None:
        r = self._session.execute(
            _GET_INTENT_OF_REVISION,
            {"tenant": tenant_id, "project": project_id, "id": revision_id},
        ).one_or_none()
        return None if r is None else _intent(r)

    def lock_source_revision(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> SourceRevisionRow | None:
        r = self._session.execute(
            _LOCK_REVISION, {"tenant": tenant_id, "project": project_id, "id": revision_id}
        ).one_or_none()
        return None if r is None else _revision(r)

    def lock_source_revision_for_share(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> SourceRevisionRow | None:
        r = self._session.execute(
            _SHARE_REVISION, {"tenant": tenant_id, "project": project_id, "id": revision_id}
        ).one_or_none()
        return None if r is None else _revision(r)

    def set_source_state(
        self,
        revision_id: uuid.UUID,
        expected_revision: int,
        state: str,
        reject_reason: str | None,
        detected_type: str | None,
        page_manifest: Mapping[str, object] | None,
    ) -> bool:
        result = self._session.execute(
            _SET_STATE,
            {
                "id": revision_id,
                "expected": expected_revision,
                "state": state,
                "reject_reason": reject_reason,
                "detected_type": detected_type,
                "page_manifest": _dump(page_manifest),
            },
        )
        return result.first() is not None

    def list_expired_pending_intents(self, now: datetime, limit: int) -> list[UploadIntentRow]:
        rows = self._session.execute(_EXPIRED, {"now": now, "limit": limit}).all()
        return [_intent(r) for r in rows]

    def lock_asset_head(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, asset_id: uuid.UUID
    ) -> tuple[SourceAssetRow, SourceRevisionRow] | None:
        r = self._session.execute(
            _LOCK_ASSET_HEAD, {"tenant": tenant_id, "project": project_id, "id": asset_id}
        ).one_or_none()
        if r is None:
            return None
        asset = SourceAssetRow(**{k: getattr(r, f"a_{k}") for k in _ASSET.split(", ")})
        return asset, _revision(r)

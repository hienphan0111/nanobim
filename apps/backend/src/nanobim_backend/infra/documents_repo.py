"""SQL access for design documents and their revisions."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import (
    DesignDocumentRow,
    DocumentCodeTaken,
    DocumentFilters,
    DocumentRevisionLabelTaken,
    DocumentRevisionRow,
    DocumentRevisionView,
    DocumentView,
)

_DOCUMENT = (
    "id, tenant_id, project_id, code, name, kind, owner_id, calc_run_id, current_revision_id, "
    "revision, created_by, created_at, updated_at"
)
_REVISION = (
    "id, tenant_id, project_id, document_id, source_revision_id, revision_label, created_at, "
    "owner_id, effective_date, external_url, created_by"
)
_DOCUMENT_COLUMNS = ", ".join(f"d.{c}" for c in _DOCUMENT.split(", "))
_INSERT_DOCUMENT = text(
    f"INSERT INTO design_documents ({_DOCUMENT}) VALUES (:id, :tenant_id, :project_id, :code, "
    ":name, :kind, :owner_id, :calc_run_id, :current_revision_id, :revision, :created_by, "
    ":created_at, :updated_at)"
)
_INSERT_REVISION = text(
    f"INSERT INTO document_revisions ({_REVISION}) VALUES (:id, :tenant_id, :project_id, "
    ":document_id, :source_revision_id, :revision_label, :created_at, :owner_id, :effective_date, "
    ":external_url, :created_by)"
)
_LOCK_DOCUMENT = text(
    f"SELECT {_DOCUMENT} FROM design_documents "
    "WHERE tenant_id = :tenant AND project_id = :project AND id = :id FOR UPDATE"
)
_SET_CURRENT = text(
    "UPDATE design_documents SET current_revision_id = :new, revision = revision + 1, "
    "updated_at = :now WHERE id = :doc AND revision = :expected RETURNING revision"
)
_SELECT_VIEW = (
    f"SELECT {_DOCUMENT_COLUMNS}, sr.id AS source_revision_id, sr.state AS source_state, "
    "CASE WHEN jsonb_typeof(sr.page_manifest -> 'pages') = 'array' "
    "THEN jsonb_array_length(sr.page_manifest -> 'pages') END AS page_count "
    "FROM design_documents d "
    "JOIN document_revisions r ON r.id = d.current_revision_id "
    "AND r.tenant_id = d.tenant_id AND r.project_id = d.project_id AND r.document_id = d.id "
    "JOIN source_revisions sr ON sr.id = r.source_revision_id "
    "AND sr.tenant_id = r.tenant_id AND sr.project_id = r.project_id "
    "WHERE d.tenant_id = :tenant AND d.project_id = :project"
)
_GET = text(f"{_SELECT_VIEW} AND d.id = :id")
_GET_REVISION = text(
    "SELECT r.id, r.tenant_id, r.project_id, r.document_id, r.source_revision_id, "
    "r.revision_label, r.created_at, r.owner_id, r.effective_date, r.external_url, r.created_by, "
    "sr.state AS source_state, sr.sha256, sr.page_manifest, "
    "sr.asset_id, sr.revision AS source_revision_number FROM document_revisions r "
    "JOIN source_revisions sr ON sr.id = r.source_revision_id "
    "AND sr.tenant_id = r.tenant_id AND sr.project_id = r.project_id "
    "WHERE r.tenant_id = :tenant AND r.project_id = :project AND r.id = :id"
)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _view(r: Any) -> DocumentView:
    return DocumentView(
        document=DesignDocumentRow(**{k: getattr(r, k) for k in _DOCUMENT.split(", ")}),
        source_revision_id=r.source_revision_id,
        source_state=r.source_state,
        page_count=r.page_count,
    )


class SqlDocumentsRepository:
    def __init__(self, session: Session) -> None:
        self._session = session

    def insert_document_with_first_revision(
        self, document: DesignDocumentRow, revision: DocumentRevisionRow
    ) -> None:
        try:
            with self._session.begin_nested():
                self._session.execute(_INSERT_DOCUMENT, vars(document))
        except IntegrityError as exc:
            if "uq_design_documents_project_code" in str(exc.orig):
                raise DocumentCodeTaken(document.code) from exc
            raise
        self._session.execute(_INSERT_REVISION, vars(revision))

    def get_document(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, document_id: uuid.UUID
    ) -> DocumentView | None:
        r = self._session.execute(
            _GET, {"tenant": tenant_id, "project": project_id, "id": document_id}
        ).one_or_none()
        return None if r is None else _view(r)

    def list_documents(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        filters: DocumentFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[DocumentView]:
        sql = _SELECT_VIEW
        params: dict[str, Any] = {"tenant": tenant_id, "project": project_id, "limit": limit}
        if filters.kind is not None:
            sql += " AND d.kind = :kind"
            params["kind"] = filters.kind
        if filters.source_states is not None:
            sql += " AND sr.state = ANY(:states)"
            params["states"] = list(filters.source_states)
        if filters.q is not None:
            sql += " AND (d.code ILIKE :q ESCAPE '\\' OR d.name ILIKE :q ESCAPE '\\')"
            params["q"] = "%" + _escape_like(filters.q) + "%"
        if after is not None:
            sql += " AND (d.created_at, d.id) > (:after_at, :after_id)"
            params["after_at"], params["after_id"] = after
        sql += " ORDER BY d.created_at, d.id LIMIT :limit"
        return [_view(r) for r in self._session.execute(text(sql), params).all()]

    def get_document_revision(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> DocumentRevisionView | None:
        r = self._session.execute(
            _GET_REVISION, {"tenant": tenant_id, "project": project_id, "id": revision_id}
        ).one_or_none()
        if r is None:
            return None
        manifest = None if r.page_manifest is None else dict(r.page_manifest)
        return DocumentRevisionView(
            revision=DocumentRevisionRow(**{k: getattr(r, k) for k in _REVISION.split(", ")}),
            source_state=r.source_state,
            sha256=r.sha256,
            page_manifest=manifest,
            asset_id=r.asset_id,
            source_revision_number=r.source_revision_number,
        )

    def lock_document(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, document_id: uuid.UUID
    ) -> DesignDocumentRow | None:
        r = self._session.execute(
            _LOCK_DOCUMENT, {"tenant": tenant_id, "project": project_id, "id": document_id}
        ).one_or_none()
        return (
            None
            if r is None
            else DesignDocumentRow(**{k: getattr(r, k) for k in _DOCUMENT.split(", ")})
        )

    def append_revision(
        self, revision: DocumentRevisionRow, expected_revision: int, now: datetime
    ) -> int:
        try:
            with self._session.begin_nested():
                self._session.execute(_INSERT_REVISION, vars(revision))
        except IntegrityError as exc:
            if "uq_document_revisions_label" in str(exc.orig):
                raise DocumentRevisionLabelTaken(revision.revision_label) from exc
            raise
        row = self._session.execute(
            _SET_CURRENT,
            {
                "new": revision.id,
                "now": now,
                "doc": revision.document_id,
                "expected": expected_revision,
            },
        ).one_or_none()
        assert row is not None, "document revision changed while its row lock was held"
        new_revision: int = row.revision
        return new_revision

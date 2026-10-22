"""Design documents and their revisions.

Revision ID: 0017
Revises: 0016
Create Date: 2026-10-22
"""

import uuid
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0017"
down_revision: str | None = "0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str, nullable: bool = False) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=nullable)


def _ts(name: str) -> sa.Column[datetime]:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())


def upgrade() -> None:
    op.create_table(
        "design_documents",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        sa.Column("code", sa.Text(), nullable=False),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("kind", sa.Text(), nullable=False),
        _uuid("owner_id"),
        _uuid("calc_run_id", nullable=True),
        _uuid("current_revision_id"),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        _uuid("created_by"),
        _ts("created_at"),
        _ts("updated_at"),
        sa.CheckConstraint("revision >= 1", name="ck_design_documents_revision"),
        sa.CheckConstraint(
            "kind IN ('DRAWING','PDF','STATIC_REPORT','CALCULATION_REPORT')",
            name="ck_design_documents_kind",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id"],
            ["projects.tenant_id", "projects.id"],
            name="fk_design_documents_project",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_design_documents_creator",
        ),
        sa.UniqueConstraint("project_id", "code", name="uq_design_documents_project_code"),
        sa.UniqueConstraint("tenant_id", "project_id", "id", name="uq_design_documents_scope_id"),
    )
    op.create_index(
        "ix_design_documents_project_code_revision",
        "design_documents",
        ["project_id", "code", "revision"],
    )
    op.create_index(
        "ix_design_documents_keyset", "design_documents", ["project_id", "created_at", "id"]
    )
    op.create_table(
        "document_revisions",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("document_id"),
        _uuid("source_revision_id"),
        sa.Column("revision_label", sa.Text(), nullable=False),
        _ts("created_at"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "document_id"],
            [
                "design_documents.tenant_id",
                "design_documents.project_id",
                "design_documents.id",
            ],
            name="fk_document_revisions_document",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "source_revision_id"],
            [
                "source_revisions.tenant_id",
                "source_revisions.project_id",
                "source_revisions.id",
            ],
            name="fk_document_revisions_source",
        ),
        sa.UniqueConstraint("document_id", "revision_label", name="uq_document_revisions_label"),
        sa.UniqueConstraint(
            "tenant_id", "project_id", "document_id", "id", name="uq_document_revisions_scope_id"
        ),
    )
    op.create_index("ix_document_revisions_source", "document_revisions", ["source_revision_id"])
    op.create_foreign_key(
        "fk_design_documents_current_revision",
        "design_documents",
        "document_revisions",
        ["tenant_id", "project_id", "id", "current_revision_id"],
        ["tenant_id", "project_id", "document_id", "id"],
        deferrable=True,
        initially="DEFERRED",
    )


def downgrade() -> None:
    op.drop_constraint(
        "fk_design_documents_current_revision", "design_documents", type_="foreignkey"
    )
    op.drop_table("document_revisions")
    op.drop_table("design_documents")

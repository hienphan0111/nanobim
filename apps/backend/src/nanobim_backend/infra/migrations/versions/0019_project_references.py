"""Project references and append-only approval records.

Revision ID: 0019
Revises: 0018
Create Date: 2026-10-23
"""

import uuid
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0019"
down_revision: str | None = "0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str, nullable: bool = False) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=nullable)


def _ts(name: str) -> sa.Column[datetime]:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())


def upgrade() -> None:
    op.create_table(
        "project_references",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("source_revision_id"),
        sa.Column("code", sa.Text(), nullable=False),
        sa.Column("code_normalized", sa.Text(), nullable=False),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("category", sa.Text(), nullable=False),
        sa.Column("discipline", sa.Text(), nullable=True),
        _uuid("owner_id"),
        sa.Column("effective_date", sa.Date(), nullable=True),
        sa.Column("state", sa.Text(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("archive_reason", sa.Text(), nullable=True),
        _uuid("created_by"),
        _ts("created_at"),
        _ts("updated_at"),
        sa.CheckConstraint("revision >= 1", name="ck_project_references_revision"),
        sa.CheckConstraint(
            "category IN ('standard','bim','guide','other')", name="ck_project_references_category"
        ),
        sa.CheckConstraint(
            "state IN ('DRAFT','IN_REVIEW','APPROVED_ACTIVE','SUPERSEDED','ARCHIVED')",
            name="ck_project_references_state",
        ),
        sa.CheckConstraint(
            "(state = 'ARCHIVED') = (archive_reason IS NOT NULL)",
            name="ck_project_references_archive_reason",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id"],
            ["projects.tenant_id", "projects.id"],
            name="fk_project_references_project",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "source_revision_id"],
            [
                "source_revisions.tenant_id",
                "source_revisions.project_id",
                "source_revisions.id",
            ],
            name="fk_project_references_source",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "owner_id"],
            ["users.tenant_id", "users.id"],
            name="fk_project_references_owner",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_project_references_creator",
        ),
        sa.UniqueConstraint("tenant_id", "project_id", "id", name="uq_project_references_scope_id"),
    )
    op.create_index(
        "ix_project_references_keyset", "project_references", ["project_id", "created_at", "id"]
    )
    op.create_index(
        "uq_project_references_open_code",
        "project_references",
        ["project_id", "code_normalized"],
        unique=True,
        postgresql_where=sa.text("state IN ('DRAFT','IN_REVIEW')"),
    )
    op.create_index(
        "uq_project_references_active_code",
        "project_references",
        ["project_id", "code_normalized"],
        unique=True,
        postgresql_where=sa.text("state = 'APPROVED_ACTIVE'"),
    )
    op.create_table(
        "approval_records",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("resource_id"),
        _uuid("revision_id"),
        sa.Column("decision", sa.Text(), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        _uuid("actor_id"),
        _ts("created_at"),
        sa.CheckConstraint("decision IN ('APPROVE','REJECT')", name="ck_approval_records_decision"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "resource_id"],
            [
                "project_references.tenant_id",
                "project_references.project_id",
                "project_references.id",
            ],
            name="fk_approval_records_resource",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "actor_id"],
            ["users.tenant_id", "users.id"],
            name="fk_approval_records_actor",
        ),
    )
    op.create_index(
        "ix_approval_records_resource", "approval_records", ["resource_id", "created_at", "id"]
    )
    op.execute(
        "CREATE FUNCTION approval_records_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ "
        "BEGIN RAISE EXCEPTION 'approval_records is append-only' "
        "USING ERRCODE = 'integrity_constraint_violation'; "
        "END $$"
    )
    op.execute(
        "CREATE TRIGGER approval_records_append_only BEFORE UPDATE OR DELETE ON approval_records "
        "FOR EACH ROW EXECUTE FUNCTION approval_records_append_only()"
    )


def downgrade() -> None:
    op.execute("DROP TRIGGER approval_records_append_only ON approval_records")
    op.execute("DROP FUNCTION approval_records_append_only()")
    op.drop_table("approval_records")
    op.drop_table("project_references")

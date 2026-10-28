"""Project basis versions (immutable content, mutable lifecycle) and basis approval records.

Revision ID: 0025
Revises: 0024
Create Date: 2026-10-28
"""

import uuid
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0025"
down_revision: str | None = "0024"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def _ts(name: str) -> sa.Column[datetime]:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())


def upgrade() -> None:
    op.create_table(
        "basis_versions",
        _uuid("tenant_id"),
        _uuid("project_id"),
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("sequence", sa.Integer(), nullable=False),
        sa.Column(
            "source_revision_ids", postgresql.ARRAY(postgresql.UUID(as_uuid=True)), nullable=False
        ),
        sa.Column("assumptions", sa.Text(), nullable=True),
        sa.Column("effective_date", sa.Date(), nullable=False),
        _uuid("created_by"),
        _ts("created_at"),
        sa.Column("state", sa.Text(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        _ts("updated_at"),
        sa.CheckConstraint("sequence >= 1", name="ck_basis_versions_sequence"),
        sa.CheckConstraint("revision >= 1", name="ck_basis_versions_revision"),
        sa.CheckConstraint(
            "state IN ('IN_REVIEW','APPROVED_ACTIVE','SUPERSEDED','REJECTED')",
            name="ck_basis_versions_state",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id"],
            ["projects.tenant_id", "projects.id"],
            name="fk_basis_versions_project",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_basis_versions_creator",
        ),
        sa.UniqueConstraint("tenant_id", "project_id", "sequence", name="uq_basis_versions_seq"),
        sa.UniqueConstraint("tenant_id", "project_id", "id", name="uq_basis_versions_scope_id"),
    )
    op.create_index(
        "uq_basis_versions_active",
        "basis_versions",
        ["tenant_id", "project_id"],
        unique=True,
        postgresql_where=sa.text("state = 'APPROVED_ACTIVE'"),
    )
    op.execute(
        "CREATE FUNCTION basis_versions_guard() RETURNS trigger LANGUAGE plpgsql AS $$ "
        "BEGIN "
        "IF TG_OP = 'DELETE' THEN "
        "RAISE EXCEPTION 'basis_versions rows are never deleted' "
        "USING ERRCODE = 'integrity_constraint_violation'; END IF; "
        "IF (NEW.tenant_id, NEW.project_id, NEW.id, NEW.sequence, NEW.source_revision_ids, "
        "NEW.assumptions, NEW.effective_date, NEW.created_by, NEW.created_at) "
        "IS DISTINCT FROM (OLD.tenant_id, OLD.project_id, OLD.id, OLD.sequence, "
        "OLD.source_revision_ids, OLD.assumptions, OLD.effective_date, OLD.created_by, "
        "OLD.created_at) THEN "
        "RAISE EXCEPTION 'basis_versions content is immutable' "
        "USING ERRCODE = 'integrity_constraint_violation'; END IF; "
        "RETURN NEW; END $$"
    )
    op.execute(
        "CREATE TRIGGER basis_versions_guard BEFORE UPDATE OR DELETE ON basis_versions "
        "FOR EACH ROW EXECUTE FUNCTION basis_versions_guard()"
    )
    op.create_table(
        "basis_approval_records",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("resource_id"),
        _uuid("revision_id"),
        sa.Column("decision", sa.Text(), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        _uuid("actor_id"),
        _ts("created_at"),
        sa.CheckConstraint(
            "decision IN ('APPROVE','REJECT')", name="ck_basis_approval_records_decision"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "resource_id"],
            ["basis_versions.tenant_id", "basis_versions.project_id", "basis_versions.id"],
            name="fk_basis_approval_records_resource",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "actor_id"],
            ["users.tenant_id", "users.id"],
            name="fk_basis_approval_records_actor",
        ),
    )
    op.create_index(
        "ix_basis_approval_records_resource",
        "basis_approval_records",
        ["resource_id", "created_at", "id"],
    )
    op.execute(
        "CREATE FUNCTION basis_approval_records_append_only() RETURNS trigger "
        "LANGUAGE plpgsql AS $$ "
        "BEGIN RAISE EXCEPTION 'basis_approval_records is append-only' "
        "USING ERRCODE = 'integrity_constraint_violation'; "
        "END $$"
    )
    op.execute(
        "CREATE TRIGGER basis_approval_records_append_only BEFORE UPDATE OR DELETE "
        "ON basis_approval_records FOR EACH ROW "
        "EXECUTE FUNCTION basis_approval_records_append_only()"
    )


def downgrade() -> None:
    op.execute("DROP TRIGGER basis_approval_records_append_only ON basis_approval_records")
    op.execute("DROP FUNCTION basis_approval_records_append_only()")
    op.drop_table("basis_approval_records")
    op.execute("DROP TRIGGER basis_versions_guard ON basis_versions")
    op.execute("DROP FUNCTION basis_versions_guard()")
    op.drop_table("basis_versions")

"""Model snapshots and their pages.

Revision ID: 0029
Revises: 0028
Create Date: 2026-11-27
"""

import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0029"
down_revision: str | None = "0028"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def upgrade() -> None:
    op.create_table(
        "model_snapshots",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("binding_id"),
        _uuid("session_id"),
        sa.Column("document_key", sa.Text(), nullable=False),
        sa.Column("revit_build", sa.Text(), nullable=False),
        sa.Column("epoch_start", sa.BigInteger(), nullable=False),
        sa.Column("epoch_end", sa.BigInteger(), nullable=False),
        sa.Column("scope_hash", sa.CHAR(64), nullable=False),
        sa.Column("scope", postgresql.JSONB(), nullable=False),
        sa.Column("fields", postgresql.JSONB(), nullable=False),
        sa.Column("state", sa.Text(), nullable=False),
        sa.Column("declared_state", sa.Text(), nullable=False),
        sa.Column("coverage", postgresql.JSONB(), nullable=False),
        sa.Column("element_count", sa.Integer(), nullable=False),
        sa.Column("page_count", sa.Integer(), nullable=False),
        sa.Column("content_sha256", sa.CHAR(64), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        _uuid("created_by"),
        sa.CheckConstraint(
            "state IN ('RECEIVING','COMPLETE','PARTIAL')", name="ck_model_snapshots_state"
        ),
        sa.CheckConstraint(
            "declared_state IN ('COMPLETE','PARTIAL')", name="ck_model_snapshots_declared_state"
        ),
        sa.CheckConstraint(
            "element_count BETWEEN 0 AND 10000", name="ck_model_snapshots_element_count"
        ),
        sa.CheckConstraint("page_count BETWEEN 1 AND 1000", name="ck_model_snapshots_page_count"),
        sa.CheckConstraint("epoch_end >= epoch_start", name="ck_model_snapshots_epoch"),
        sa.CheckConstraint(
            "(state = 'RECEIVING') = (content_sha256 IS NULL) "
            "AND (state = 'RECEIVING') = (completed_at IS NULL)",
            name="ck_model_snapshots_completion",
        ),
        sa.UniqueConstraint("tenant_id", "project_id", "id", name="uq_model_snapshots_scope_id"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "binding_id"],
            ["model_bindings.tenant_id", "model_bindings.project_id", "model_bindings.id"],
            name="fk_model_snapshots_binding",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_model_snapshots_creator",
        ),
    )
    op.create_index("ix_model_snapshots_state_created", "model_snapshots", ["state", "created_at"])
    op.create_table(
        "model_snapshot_pages",
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("snapshot_id"),
        sa.Column("page_index", sa.Integer(), nullable=False),
        sa.Column("elements", postgresql.JSONB(), nullable=False),
        sa.Column("element_count", sa.Integer(), nullable=False),
        sa.Column("body_sha256", sa.CHAR(64), nullable=False),
        sa.PrimaryKeyConstraint(
            "tenant_id", "project_id", "snapshot_id", "page_index", name="pk_model_snapshot_pages"
        ),
        sa.CheckConstraint("page_index >= 0", name="ck_model_snapshot_pages_index"),
        sa.CheckConstraint(
            "element_count BETWEEN 0 AND 200", name="ck_model_snapshot_pages_element_count"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "snapshot_id"],
            ["model_snapshots.tenant_id", "model_snapshots.project_id", "model_snapshots.id"],
            name="fk_model_snapshot_pages_snapshot",
            ondelete="CASCADE",
        ),
    )


def downgrade() -> None:
    op.drop_table("model_snapshot_pages")
    op.drop_index("ix_model_snapshots_state_created", table_name="model_snapshots")
    op.drop_table("model_snapshots")

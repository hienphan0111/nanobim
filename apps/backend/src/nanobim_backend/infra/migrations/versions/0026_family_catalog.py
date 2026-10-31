"""Family catalog: family revisions and their types.

Revision ID: 0026
Revises: 0025
Create Date: 2026-10-31
"""

import uuid
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0026"
down_revision: str | None = "0025"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def _ts(name: str) -> sa.Column[datetime]:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())


def upgrade() -> None:
    op.create_table(
        "family_revisions",
        _uuid("tenant_id"),
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("family_id"),
        _uuid("catalog_id"),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("category", sa.Text(), nullable=False),
        sa.Column("discipline", sa.Text(), nullable=True),
        sa.Column("qa_state", sa.Text(), nullable=False),
        sa.Column("revit_major", sa.Integer(), nullable=False),
        sa.Column("is_current", sa.Boolean(), nullable=False),
        sa.Column("revision", sa.BigInteger(), nullable=False, server_default="1"),
        _ts("created_at"),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], name="fk_family_revisions_tenant"),
        sa.CheckConstraint(
            "qa_state IN ('PENDING','APPROVED','REJECTED')", name="ck_family_revisions_qa_state"
        ),
        sa.CheckConstraint("revit_major >= 2020", name="ck_family_revisions_revit_major"),
        sa.UniqueConstraint("tenant_id", "id", name="uq_family_revisions_tenant_id"),
    )
    op.create_index(
        "uq_family_revisions_current",
        "family_revisions",
        ["tenant_id", "family_id"],
        unique=True,
        postgresql_where=sa.text("is_current"),
    )
    op.execute(
        "CREATE INDEX ix_family_revisions_listing ON family_revisions "
        "(tenant_id, lower(name), family_id) WHERE is_current"
    )
    op.create_table(
        "family_types",
        _uuid("tenant_id"),
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("family_revision_id"),
        sa.Column("name", sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], name="fk_family_types_tenant"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "family_revision_id"],
            ["family_revisions.tenant_id", "family_revisions.id"],
            name="fk_family_types_revision",
        ),
    )
    op.create_index("ix_family_types_revision", "family_types", ["family_revision_id"])


def downgrade() -> None:
    op.drop_table("family_types")
    op.drop_table("family_revisions")

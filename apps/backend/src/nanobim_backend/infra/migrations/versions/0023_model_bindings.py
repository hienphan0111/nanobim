"""Model bindings: project documents registered by stable identity.

Revision ID: 0023
Revises: 0022
Create Date: 2026-10-27
"""

import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0023"
down_revision: str | None = "0022"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def upgrade() -> None:
    op.create_table(
        "model_bindings",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        sa.Column("document_key", sa.Text(), nullable=False),
        sa.Column("identity_kind", sa.Text(), nullable=False),
        _uuid("lineage_id"),
        sa.Column("display_name", sa.Text(), nullable=False),
        sa.Column("discipline", sa.Text()),
        sa.Column("state", sa.Text(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        _uuid("bound_by_user_id"),
        _uuid("bound_by_device_id"),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], name="fk_model_bindings_tenant"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id"],
            ["projects.tenant_id", "projects.id"],
            name="fk_model_bindings_project",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "bound_by_user_id"],
            ["users.tenant_id", "users.id"],
            name="fk_model_bindings_user",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "bound_by_device_id"],
            ["devices.tenant_id", "devices.device_id"],
            name="fk_model_bindings_device",
        ),
        sa.CheckConstraint(
            "char_length(document_key) BETWEEN 1 AND 512", name="ck_model_bindings_document_key"
        ),
        sa.CheckConstraint(
            "identity_kind IN ('STANDALONE','CENTRAL','CLOUD')", name="ck_model_bindings_kind"
        ),
        sa.CheckConstraint(
            "char_length(display_name) BETWEEN 1 AND 255", name="ck_model_bindings_display_name"
        ),
        sa.CheckConstraint(
            "discipline IS NULL OR char_length(discipline) <= 64",
            name="ck_model_bindings_discipline",
        ),
        sa.CheckConstraint("state = 'CLOSED'", name="ck_model_bindings_state"),
        sa.CheckConstraint("revision >= 1", name="ck_model_bindings_revision"),
    )
    op.create_index(
        "uq_model_bindings_identity",
        "model_bindings",
        ["tenant_id", "identity_kind", "document_key"],
        unique=True,
    )
    op.create_index(
        "ix_model_bindings_listing",
        "model_bindings",
        [
            "tenant_id",
            "project_id",
            sa.text("created_at DESC"),
            sa.text("id DESC"),
        ],
    )


def downgrade() -> None:
    op.drop_table("model_bindings")

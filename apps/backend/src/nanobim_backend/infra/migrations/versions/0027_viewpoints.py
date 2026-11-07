"""Append-only viewpoints.

Revision ID: 0027
Revises: 0026
Create Date: 2026-11-07
"""

import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0027"
down_revision: str | None = "0026"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def upgrade() -> None:
    op.create_unique_constraint(
        "uq_model_bindings_scope_id", "model_bindings", ["tenant_id", "project_id", "id"]
    )
    op.create_table(
        "viewpoints",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("image_revision_id"),
        sa.Column("image_sha256", sa.Text(), nullable=False),
        sa.Column("captured_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("source_kind", sa.Text(), nullable=False),
        sa.Column("target", postgresql.JSONB(), nullable=False),
        _uuid("binding_id"),
        _uuid("created_by"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("image_sha256 ~ '^[a-f0-9]{64}$'", name="ck_viewpoints_image_sha256"),
        sa.CheckConstraint(
            "source_kind IN ('REVIT_CAPTURE','DOCUMENT_CROP','MANUAL_UPLOAD')",
            name="ck_viewpoints_source_kind",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id"],
            ["projects.tenant_id", "projects.id"],
            name="fk_viewpoints_project",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "image_revision_id"],
            [
                "source_revisions.tenant_id",
                "source_revisions.project_id",
                "source_revisions.id",
            ],
            name="fk_viewpoints_image_revision",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "binding_id"],
            ["model_bindings.tenant_id", "model_bindings.project_id", "model_bindings.id"],
            name="fk_viewpoints_binding",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_viewpoints_creator",
        ),
    )
    op.create_index("ix_viewpoints_project_id", "viewpoints", ["tenant_id", "project_id", "id"])
    op.execute(
        "CREATE FUNCTION viewpoints_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ "
        "BEGIN RAISE EXCEPTION 'viewpoints is append-only' "
        "USING ERRCODE = 'integrity_constraint_violation'; END $$"
    )
    op.execute(
        "CREATE TRIGGER viewpoints_append_only BEFORE UPDATE OR DELETE ON viewpoints "
        "FOR EACH ROW EXECUTE FUNCTION viewpoints_append_only()"
    )


def downgrade() -> None:
    op.execute("DROP TRIGGER viewpoints_append_only ON viewpoints")
    op.execute("DROP FUNCTION viewpoints_append_only()")
    op.drop_index("ix_viewpoints_project_id", table_name="viewpoints")
    op.drop_table("viewpoints")
    op.drop_constraint("uq_model_bindings_scope_id", "model_bindings", type_="unique")

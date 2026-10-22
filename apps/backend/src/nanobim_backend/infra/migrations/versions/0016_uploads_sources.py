"""Upload intents, source assets and their immutable source revisions.

Revision ID: 0016
Revises: 0015
Create Date: 2026-10-22
"""

import uuid
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0016"
down_revision: str | None = "0015"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_SHA256 = "sha256 ~ '^[0-9a-f]{64}$'"


def _uuid(name: str, nullable: bool = False) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=nullable)


def _ts(name: str, nullable: bool = False, default: bool = True) -> sa.Column[datetime]:
    return sa.Column(
        name,
        sa.DateTime(timezone=True),
        nullable=nullable,
        server_default=sa.func.now() if default else None,
    )


def upgrade() -> None:
    op.create_table(
        "upload_intents",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("created_by"),
        sa.Column("purpose", sa.Text(), nullable=False),
        sa.Column("file_name", sa.Text(), nullable=False),
        sa.Column("mime_type", sa.Text(), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("object_key", sa.Text(), nullable=False),
        sa.Column("state", sa.Text(), nullable=False, server_default="PENDING"),
        _ts("expires_at", default=False),
        _ts("created_at"),
        _ts("finalized_at", nullable=True, default=False),
        sa.CheckConstraint("size_bytes > 0", name="ck_upload_intents_size"),
        sa.CheckConstraint(_SHA256, name="ck_upload_intents_sha256"),
        sa.CheckConstraint(
            "state IN ('PENDING','FINALIZED','FAILED')", name="ck_upload_intents_state"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id"],
            ["projects.tenant_id", "projects.id"],
            name="fk_upload_intents_project",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_upload_intents_creator",
        ),
        sa.UniqueConstraint("object_key", name="uq_upload_intents_object_key"),
        sa.UniqueConstraint("tenant_id", "project_id", "id", name="uq_upload_intents_scope_id"),
    )
    op.create_index("ix_upload_intents_state_expires", "upload_intents", ["state", "expires_at"])
    op.create_table(
        "source_assets",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("original_name", sa.Text(), nullable=False),
        _uuid("created_by"),
        _ts("created_at"),
        _uuid("upload_id", nullable=True),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id"],
            ["projects.tenant_id", "projects.id"],
            name="fk_source_assets_project",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_source_assets_creator",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "upload_id"],
            ["upload_intents.tenant_id", "upload_intents.project_id", "upload_intents.id"],
            name="fk_source_assets_upload",
        ),
        sa.UniqueConstraint("upload_id", name="uq_source_assets_upload"),
        sa.UniqueConstraint("tenant_id", "project_id", "id", name="uq_source_assets_scope_id"),
    )
    op.create_table(
        "source_revisions",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("asset_id"),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("object_key", sa.Text(), nullable=False),
        sa.Column("state", sa.Text(), nullable=False, server_default="QUARANTINED"),
        sa.Column("reject_reason", sa.Text(), nullable=True),
        sa.Column("detected_type", sa.Text(), nullable=True),
        sa.Column("page_manifest", postgresql.JSONB(), nullable=True),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        _ts("created_at"),
        _ts("updated_at"),
        sa.CheckConstraint("number >= 1", name="ck_source_revisions_number"),
        sa.CheckConstraint("revision >= 1", name="ck_source_revisions_revision"),
        sa.CheckConstraint("size_bytes > 0", name="ck_source_revisions_size"),
        sa.CheckConstraint(_SHA256, name="ck_source_revisions_sha256"),
        sa.CheckConstraint(
            "state IN ('QUARANTINED','PROCESSING','READY','REJECTED')",
            name="ck_source_revisions_state",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "asset_id"],
            ["source_assets.tenant_id", "source_assets.project_id", "source_assets.id"],
            name="fk_source_revisions_asset",
        ),
        sa.UniqueConstraint("asset_id", "number", name="uq_source_revisions_asset_number"),
        sa.UniqueConstraint("tenant_id", "project_id", "id", name="uq_source_revisions_scope_id"),
    )
    op.create_index(
        "ix_source_revisions_asset_revision", "source_revisions", ["asset_id", "revision"]
    )


def downgrade() -> None:
    op.drop_table("source_revisions")
    op.drop_table("source_assets")
    op.drop_table("upload_intents")

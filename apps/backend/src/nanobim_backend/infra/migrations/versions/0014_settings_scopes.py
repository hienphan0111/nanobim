"""Settings scopes: one stable server id per USER, TENANT and PROJECT owner.

Revision ID: 0014
Revises: 0013
Create Date: 2026-10-22
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0014"
down_revision: str | None = "0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "settings_scopes",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("tenant_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("owner_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        sa.Column(
            "values",
            postgresql.JSONB(),
            nullable=False,
            server_default=sa.text("'{}'::jsonb"),
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], name="fk_settings_scopes_tenant"),
        sa.CheckConstraint("kind IN ('USER','TENANT','PROJECT')", name="ck_settings_scopes_kind"),
        sa.CheckConstraint("revision >= 1", name="ck_settings_scopes_revision"),
        sa.UniqueConstraint("tenant_id", "kind", "owner_id", name="uq_settings_scopes_owner"),
    )
    op.execute(
        "INSERT INTO settings_scopes (id, tenant_id, kind, owner_id) "
        "SELECT gen_random_uuid(), tenant_id, 'PROJECT', id FROM projects "
        "ON CONFLICT (tenant_id, kind, owner_id) DO NOTHING"
    )
    op.execute(
        "INSERT INTO settings_scopes (id, tenant_id, kind, owner_id) "
        "SELECT gen_random_uuid(), id, 'TENANT', id FROM tenants "
        "ON CONFLICT (tenant_id, kind, owner_id) DO NOTHING"
    )


def downgrade() -> None:
    op.drop_table("settings_scopes")

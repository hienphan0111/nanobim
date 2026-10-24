"""Provider credentials: encrypted API keys, attached to a TENANT settings scope.

Revision ID: 0022
Revises: 0021
Create Date: 2026-10-24
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0022"
down_revision: str | None = "0021"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_unique_constraint(
        "uq_settings_scopes_tenant_id", "settings_scopes", ["tenant_id", "id"]
    )
    op.create_table(
        "provider_credentials",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("tenant_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("provider_kind", sa.Text(), nullable=False),
        sa.Column("ciphertext", postgresql.BYTEA()),
        sa.Column("nonce", postgresql.BYTEA()),
        sa.Column("key_id", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("deleted_at", sa.DateTime(timezone=True)),
        sa.Column("settings_scope_id", postgresql.UUID(as_uuid=True)),
        sa.UniqueConstraint("tenant_id", "id", name="uq_provider_credentials_tenant_id"),
        sa.ForeignKeyConstraint(
            ["tenant_id"], ["tenants.id"], name="fk_provider_credentials_tenant"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_provider_credentials_created_by",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "settings_scope_id"],
            ["settings_scopes.tenant_id", "settings_scopes.id"],
            name="fk_provider_credentials_scope",
        ),
        sa.CheckConstraint(
            "provider_kind IN ('anthropic','openai','openai_compatible')",
            name="ck_provider_credentials_kind",
        ),
        sa.CheckConstraint(
            "(deleted_at IS NULL) = (ciphertext IS NOT NULL)",
            name="ck_provider_credentials_deleted",
        ),
        sa.CheckConstraint(
            "(ciphertext IS NULL) = (nonce IS NULL)", name="ck_provider_credentials_nonce_pair"
        ),
        sa.CheckConstraint(
            "deleted_at IS NULL OR settings_scope_id IS NULL",
            name="ck_provider_credentials_deleted_detached",
        ),
        sa.CheckConstraint(
            "nonce IS NULL OR octet_length(nonce) = 12", name="ck_provider_credentials_nonce_len"
        ),
    )
    op.create_index(
        "ix_provider_credentials_scope",
        "provider_credentials",
        ["tenant_id", "settings_scope_id"],
        postgresql_where=sa.text("settings_scope_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_table("provider_credentials")
    op.drop_constraint("uq_settings_scopes_tenant_id", "settings_scopes", type_="unique")

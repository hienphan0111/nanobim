"""Tenant issuer link and user profile fields for just-in-time provisioning.

Existing tenants get a placeholder issuer (``urn:nanobim:unassigned:<id>``) that must be replaced
before their users can sign in; a real issuer is never guessed.

Revision ID: 0008
Revises: 0007
Create Date: 2026-10-21
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0008"
down_revision: str | None = "0007"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("tenants", sa.Column("oidc_issuer", sa.Text(), nullable=True))
    op.add_column("tenants", sa.Column("name", sa.Text(), nullable=True))
    op.execute("UPDATE tenants SET oidc_issuer = 'urn:nanobim:unassigned:' || id::text")
    op.alter_column("tenants", "oidc_issuer", nullable=False)
    op.create_unique_constraint("uq_tenants_oidc_issuer", "tenants", ["oidc_issuer"])
    op.add_column("users", sa.Column("display_name", sa.Text(), nullable=False, server_default=""))
    op.add_column("users", sa.Column("email", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "email")
    op.drop_column("users", "display_name")
    op.drop_constraint("uq_tenants_oidc_issuer", "tenants", type_="unique")
    op.drop_column("tenants", "name")
    op.drop_column("tenants", "oidc_issuer")

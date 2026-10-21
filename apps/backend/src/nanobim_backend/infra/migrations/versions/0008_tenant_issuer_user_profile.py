"""Tenant issuer link and user profile fields for just-in-time provisioning.

A tenant's issuer is backfilled from its users only when that is unambiguous: a tenant whose users
span several issuers, or an issuer shared by two tenants, aborts the migration. Tenants without
users keep a NULL issuer until ``seed-tenant`` sets it. A composite foreign key makes a user whose
issuer differs from its tenant's issuer impossible.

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


def _backfill() -> None:
    conn = op.get_bind()
    mixed = conn.execute(
        sa.text(
            "SELECT tenant_id FROM users GROUP BY tenant_id "
            "HAVING count(DISTINCT oidc_issuer) > 1 ORDER BY tenant_id LIMIT 1"
        )
    ).scalar()
    if mixed is not None:
        raise RuntimeError(
            f"cannot backfill tenants.oidc_issuer: tenant {mixed} has users from more than one "
            "issuer; reconcile users.oidc_issuer by hand and rerun the migration"
        )
    shared = conn.execute(
        sa.text(
            "SELECT oidc_issuer FROM users GROUP BY oidc_issuer "
            "HAVING count(DISTINCT tenant_id) > 1 ORDER BY oidc_issuer LIMIT 1"
        )
    ).scalar()
    if shared is not None:
        raise RuntimeError(
            f"cannot backfill tenants.oidc_issuer: issuer {shared!r} is used by users of more "
            "than one tenant; reconcile users.tenant_id by hand and rerun the migration"
        )
    conn.execute(
        sa.text(
            "UPDATE tenants t SET oidc_issuer = u.oidc_issuer "
            "FROM (SELECT DISTINCT tenant_id, oidc_issuer FROM users) u WHERE u.tenant_id = t.id"
        )
    )


def upgrade() -> None:
    op.add_column("tenants", sa.Column("oidc_issuer", sa.Text(), nullable=True))
    op.add_column("tenants", sa.Column("name", sa.Text(), nullable=True))
    _backfill()
    op.create_unique_constraint("uq_tenants_oidc_issuer", "tenants", ["oidc_issuer"])
    op.create_unique_constraint("uq_tenants_id_oidc_issuer", "tenants", ["id", "oidc_issuer"])
    op.create_foreign_key(
        "fk_users_tenant_issuer",
        "users",
        "tenants",
        ["tenant_id", "oidc_issuer"],
        ["id", "oidc_issuer"],
    )
    op.add_column("users", sa.Column("display_name", sa.Text(), nullable=False, server_default=""))
    op.add_column("users", sa.Column("email", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "email")
    op.drop_column("users", "display_name")
    op.drop_constraint("fk_users_tenant_issuer", "users", type_="foreignkey")
    op.drop_constraint("uq_tenants_id_oidc_issuer", "tenants", type_="unique")
    op.drop_constraint("uq_tenants_oidc_issuer", "tenants", type_="unique")
    op.drop_column("tenants", "name")
    op.drop_column("tenants", "oidc_issuer")

"""Backend-internal project capability grants (technical.approve).

Revision ID: 0020
Revises: 0019
Create Date: 2026-10-23
"""

import uuid
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0020"
down_revision: str | None = "0019"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def _ts(name: str) -> sa.Column[datetime]:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())


def upgrade() -> None:
    # The composite FK needs a unique key on the memberships table that includes the tenant.
    op.create_unique_constraint(
        "uq_memberships_scope", "project_memberships", ["tenant_id", "project_id", "user_id"]
    )
    op.create_table(
        "project_capability_grants",
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("user_id"),
        sa.Column("capability", sa.Text(), nullable=False),
        _ts("granted_at"),
        sa.PrimaryKeyConstraint("tenant_id", "project_id", "user_id", "capability"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "user_id"],
            [
                "project_memberships.tenant_id",
                "project_memberships.project_id",
                "project_memberships.user_id",
            ],
            name="fk_capability_grants_membership",
        ),
        sa.CheckConstraint(
            "capability IN ('technical.approve')", name="ck_capability_grants_capability"
        ),
    )


def downgrade() -> None:
    op.drop_table("project_capability_grants")
    op.drop_constraint("uq_memberships_scope", "project_memberships", type_="unique")

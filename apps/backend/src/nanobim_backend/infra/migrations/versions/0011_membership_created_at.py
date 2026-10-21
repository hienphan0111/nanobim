"""Membership creation time, the keyset key of ``listMembers`` with ``user_id``.

Revision ID: 0011
Revises: 0010
Create Date: 2026-10-21
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0011"
down_revision: str | None = "0010"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Existing rows are backfilled with now(); ties are broken by user_id.
    op.add_column(
        "project_memberships",
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
    )
    op.create_index(
        "ix_project_memberships_page",
        "project_memberships",
        ["tenant_id", "project_id", "created_at", "user_id"],
    )


def downgrade() -> None:
    op.drop_index("ix_project_memberships_page", table_name="project_memberships")
    op.drop_column("project_memberships", "created_at")

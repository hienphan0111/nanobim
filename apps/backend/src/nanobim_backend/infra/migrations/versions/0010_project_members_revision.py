"""Member-set revision on projects (the ETag of ``listMembers``).

Revision ID: 0010
Revises: 0009
Create Date: 2026-10-21
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0010"
down_revision: str | None = "0009"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "projects",
        sa.Column("members_revision", sa.Integer(), nullable=False, server_default="1"),
    )
    op.create_check_constraint("ck_projects_members_revision", "projects", "members_revision >= 1")


def downgrade() -> None:
    op.drop_constraint("ck_projects_members_revision", "projects", type_="check")
    op.drop_column("projects", "members_revision")

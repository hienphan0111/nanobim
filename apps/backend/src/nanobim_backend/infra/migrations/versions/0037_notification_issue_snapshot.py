"""Store the issue code and title on a notification as they were at event time.

Revision ID: 0037
Revises: 0036
Create Date: 2026-12-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0037"
down_revision: str | None = "0036"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("notifications", sa.Column("issue_code", sa.Text(), nullable=True))
    op.add_column("notifications", sa.Column("issue_title", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("notifications", "issue_title")
    op.drop_column("notifications", "issue_code")

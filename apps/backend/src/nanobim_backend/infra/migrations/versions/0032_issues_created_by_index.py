"""Index issues by creator for the createdBy list filter.

Revision ID: 0032
Revises: 0031
Create Date: 2026-11-29
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0032"
down_revision: str | None = "0031"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

INDEX = "ix_issues_created_by"


def upgrade() -> None:
    op.create_index(
        INDEX,
        "issues",
        ["tenant_id", "project_id", "created_by", sa.text("created_at DESC"), sa.text("id DESC")],
    )


def downgrade() -> None:
    op.drop_index(INDEX, table_name="issues")

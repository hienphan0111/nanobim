"""Audit rows without a project (USER and TENANT settings writes).

The composite foreign key to ``projects`` stays; PostgreSQL skips it while ``project_id`` is NULL.

Revision ID: 0015
Revises: 0014
Create Date: 2026-10-22
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0015"
down_revision: str | None = "0014"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.alter_column("audit_records", "project_id", nullable=True)


def downgrade() -> None:
    # Audit rows are append-only, so this fails while project-less rows exist.
    op.alter_column("audit_records", "project_id", nullable=False)

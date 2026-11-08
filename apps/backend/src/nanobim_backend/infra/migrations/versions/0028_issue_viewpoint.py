"""Issues reference the viewpoint captured with them.

Revision ID: 0028
Revises: 0027
Create Date: 2026-11-08
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0028"
down_revision: str | None = "0027"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # issues.viewpoint_id already exists (0013) as a bare nullable uuid; add the FK.
    op.create_foreign_key("fk_issues_viewpoint", "issues", "viewpoints", ["viewpoint_id"], ["id"])


def downgrade() -> None:
    op.drop_constraint("fk_issues_viewpoint", "issues", type_="foreignkey")

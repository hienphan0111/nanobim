"""Give every issue a per-project number (rendered ``ISS-<n>``) from a project counter.

Revision ID: 0034
Revises: 0033
Create Date: 2026-12-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0034"
down_revision: str | None = "0033"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "projects", sa.Column("issue_seq", sa.Integer(), nullable=False, server_default="0")
    )
    op.add_column("issues", sa.Column("number", sa.Integer(), nullable=True))
    op.execute(
        "UPDATE issues SET number = n.rn FROM ("
        "SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY created_at, id) AS rn "
        "FROM issues) n WHERE issues.id = n.id"
    )
    op.execute(
        "UPDATE projects SET issue_seq = c.mx FROM ("
        "SELECT project_id, max(number) AS mx FROM issues GROUP BY project_id) c "
        "WHERE projects.id = c.project_id"
    )
    op.alter_column("issues", "number", nullable=False)
    op.execute(
        "CREATE FUNCTION issues_assign_number() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN "
        "IF NEW.number IS NULL THEN "
        "UPDATE projects SET issue_seq = issue_seq + 1 WHERE id = NEW.project_id "
        "RETURNING issue_seq INTO NEW.number; END IF; RETURN NEW; END $$"
    )
    op.execute(
        "CREATE TRIGGER issues_assign_number BEFORE INSERT ON issues "
        "FOR EACH ROW EXECUTE FUNCTION issues_assign_number()"
    )
    op.create_check_constraint("ck_issues_number", "issues", "number >= 1")
    op.create_index("uq_issues_project_number", "issues", ["project_id", "number"], unique=True)


def downgrade() -> None:
    op.execute("DROP TRIGGER issues_assign_number ON issues")
    op.execute("DROP FUNCTION issues_assign_number()")
    op.drop_index("uq_issues_project_number", table_name="issues")
    op.drop_constraint("ck_issues_number", "issues", type_="check")
    op.drop_column("issues", "number")
    op.drop_column("projects", "issue_seq")

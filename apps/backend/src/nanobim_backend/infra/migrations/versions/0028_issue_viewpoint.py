"""Issues reference the viewpoint captured with them, within their own tenant and project.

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
    # issues.viewpoint_id already exists (0013) as a bare nullable uuid. The composite FK is
    # MATCH SIMPLE, so a NULL viewpoint_id stays allowed.
    op.create_unique_constraint(
        "uq_viewpoints_scope_id", "viewpoints", ["tenant_id", "project_id", "id"]
    )
    op.create_foreign_key(
        "fk_issues_viewpoint",
        "issues",
        "viewpoints",
        ["tenant_id", "project_id", "viewpoint_id"],
        ["tenant_id", "project_id", "id"],
    )
    # source_binding_id (0013) predates model_bindings and had no FK. NULL stays allowed.
    op.create_foreign_key(
        "fk_issues_source_binding",
        "issues",
        "model_bindings",
        ["tenant_id", "project_id", "source_binding_id"],
        ["tenant_id", "project_id", "id"],
    )


def downgrade() -> None:
    op.drop_constraint("fk_issues_source_binding", "issues", type_="foreignkey")
    op.drop_constraint("fk_issues_viewpoint", "issues", type_="foreignkey")
    op.drop_constraint("uq_viewpoints_scope_id", "viewpoints", type_="unique")

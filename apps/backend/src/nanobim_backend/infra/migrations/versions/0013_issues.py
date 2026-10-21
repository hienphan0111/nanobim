"""Issues and their comments.

Revision ID: 0013
Revises: 0012
Create Date: 2026-10-21
"""

import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0013"
down_revision: str | None = "0012"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_STATUSES = "'OPEN','TRIAGED','IN_PROGRESS','RESOLVED_PENDING_CHECK','CLOSED','REOPENED'"


def _uuid(name: str, nullable: bool = False) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=nullable)


def upgrade() -> None:
    op.create_table(
        "issues",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("status", sa.Text(), nullable=False, server_default="OPEN"),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("severity", sa.Text(), nullable=False),
        _uuid("assignee_id"),
        _uuid("created_by", nullable=True),
        sa.Column("due_date", sa.Date(), nullable=True),
        sa.Column("source_kind", sa.Text(), nullable=False),
        _uuid("source_snapshot_id", nullable=True),
        _uuid("source_binding_id", nullable=True),
        _uuid("source_document_revision_id", nullable=True),
        sa.Column("source_page_index", sa.Integer(), nullable=True),
        _uuid("viewpoint_id", nullable=True),
        _uuid("finding_id", nullable=True),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.CheckConstraint("revision >= 1", name="ck_issues_revision"),
        sa.CheckConstraint(f"status IN ({_STATUSES})", name="ck_issues_status"),
        sa.CheckConstraint(
            "severity IN ('LOW','MEDIUM','HIGH','CRITICAL')", name="ck_issues_severity"
        ),
        sa.CheckConstraint(
            "source_kind IN ('MODEL','DOCUMENT','GENERAL')", name="ck_issues_source_kind"
        ),
        sa.CheckConstraint(
            "source_page_index IS NULL OR source_page_index >= 1", name="ck_issues_page_index"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id"],
            ["projects.tenant_id", "projects.id"],
            name="fk_issues_project",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "assignee_id"],
            ["users.tenant_id", "users.id"],
            name="fk_issues_assignee",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_issues_creator",
        ),
        sa.UniqueConstraint("tenant_id", "project_id", "id", name="uq_issues_project_id"),
    )
    op.execute(
        "CREATE INDEX ix_issues_project_created ON issues "
        "(tenant_id, project_id, created_at DESC, id DESC)"
    )
    op.create_index(
        "ix_issues_project_assignee_status",
        "issues",
        ["tenant_id", "project_id", "assignee_id", "status"],
    )
    op.create_table(
        "issue_comments",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        sa.Column("issue_id", postgresql.UUID(as_uuid=True), nullable=False),
        _uuid("author_id"),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column(
            "attachment_revision_ids",
            postgresql.ARRAY(postgresql.UUID(as_uuid=True)),
            nullable=False,
            server_default=sa.text("'{}'"),
        ),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "issue_id"],
            ["issues.tenant_id", "issues.project_id", "issues.id"],
            name="fk_issue_comments_issue",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "author_id"],
            ["users.tenant_id", "users.id"],
            name="fk_issue_comments_author",
        ),
    )
    op.create_index("ix_issue_comments_issue", "issue_comments", ["issue_id", "created_at", "id"])


def downgrade() -> None:
    op.drop_index("ix_issue_comments_issue", table_name="issue_comments")
    op.drop_table("issue_comments")
    op.drop_index("ix_issues_project_assignee_status", table_name="issues")
    op.drop_index("ix_issues_project_created", table_name="issues")
    op.drop_table("issues")

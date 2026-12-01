"""Append-only issue timeline (``issue_events``) with a backfill of creations and comments.

Revision ID: 0035
Revises: 0034
Create Date: 2026-12-01
"""

import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0035"
down_revision: str | None = "0034"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_STATUSES = "'OPEN','TRIAGED','IN_PROGRESS','RESOLVED_PENDING_CHECK','CLOSED','REOPENED'"
_KINDS = (
    "'CREATED','TRIAGED','STARTED','SUBMITTED','CLOSED','REOPENED','REASSIGNED','EDITED',"
    "'COMMENTED'"
)


def _uuid(name: str, nullable: bool = False) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=nullable)


def upgrade() -> None:
    op.create_table(
        "issue_events",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("issue_id"),
        sa.Column("at", sa.DateTime(timezone=True), nullable=False),
        _uuid("actor_id", nullable=True),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("note", sa.Text(), nullable=False, server_default=""),
        sa.Column("from_status", sa.Text(), nullable=True),
        sa.Column("to_status", sa.Text(), nullable=True),
        _uuid("previous_assignee_id", nullable=True),
        _uuid("new_assignee_id", nullable=True),
        sa.Column(
            "changed_fields",
            postgresql.ARRAY(sa.Text()),
            nullable=False,
            server_default=sa.text("'{}'"),
        ),
        sa.Column(
            "evidence_revision_ids",
            postgresql.ARRAY(postgresql.UUID(as_uuid=True)),
            nullable=False,
            server_default=sa.text("'{}'"),
        ),
        _uuid("repair_revision_id", nullable=True),
        sa.CheckConstraint(f"kind IN ({_KINDS})", name="ck_issue_events_kind"),
        sa.CheckConstraint("char_length(note) <= 10000", name="ck_issue_events_note"),
        sa.CheckConstraint(
            f"from_status IS NULL OR from_status IN ({_STATUSES})", name="ck_issue_events_from"
        ),
        sa.CheckConstraint(
            f"to_status IS NULL OR to_status IN ({_STATUSES})", name="ck_issue_events_to"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "issue_id"],
            ["issues.tenant_id", "issues.project_id", "issues.id"],
            name="fk_issue_events_issue",
        ),
        *(
            sa.ForeignKeyConstraint(
                ["tenant_id", column],
                ["users.tenant_id", "users.id"],
                name=f"fk_issue_events_{column}",
            )
            for column in ("actor_id", "previous_assignee_id", "new_assignee_id")
        ),
    )
    op.create_index("ix_issue_events_issue", "issue_events", ["issue_id", "at", "id"])
    op.execute(
        "INSERT INTO issue_events (id, tenant_id, project_id, issue_id, at, actor_id, kind, "
        "note, to_status, new_assignee_id) "
        "SELECT gen_random_uuid(), i.tenant_id, i.project_id, i.id, i.created_at, i.created_by, "
        "'CREATED', '', 'OPEN', "
        "CASE WHEN EXISTS (SELECT 1 FROM audit_records a WHERE a.entity_id = i.id "
        "AND a.action = 'transitionIssue:REASSIGN') THEN NULL ELSE i.assignee_id END "
        "FROM issues i"
    )
    op.execute(
        "INSERT INTO issue_events (id, tenant_id, project_id, issue_id, at, actor_id, kind, "
        "note, evidence_revision_ids) "
        "SELECT gen_random_uuid(), c.tenant_id, c.project_id, c.issue_id, c.created_at, "
        "c.author_id, 'COMMENTED', c.text, c.attachment_revision_ids FROM issue_comments c"
    )


def downgrade() -> None:
    op.drop_index("ix_issue_events_issue", table_name="issue_events")
    op.drop_table("issue_events")

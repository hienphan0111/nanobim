"""Append-only project event store.

Revision ID: 0006
Revises: 0005
Create Date: 2026-10-21
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0006"
down_revision: str | None = "0005"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TYPES = (
    "issue.created",
    "issue.assigned",
    "issue.transitioned",
    "source.ready",
    "source.revoked",
    "job.progressed",
    "job.completed",
    "model.context.changed",
    "operation.reconciled",
    "dependency.stale",
)
TYPE_LIST = ", ".join(f"'{t}'" for t in TYPES)


def upgrade() -> None:
    op.create_table(
        "events",
        sa.Column("seq", sa.BigInteger(), sa.Identity(always=True), primary_key=True),
        sa.Column("event_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("tenant_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("type", sa.Text(), nullable=False),
        sa.Column("schema_version", sa.Text(), nullable=False),
        sa.Column("aggregate_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("aggregate_revision", sa.Integer(), nullable=False),
        sa.Column(
            "occurred_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column("correlation_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("causation_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("payload", postgresql.JSONB(), nullable=False),
        sa.UniqueConstraint("event_id", name="uq_events_event_id"),
        sa.UniqueConstraint(
            "aggregate_id", "type", "aggregate_revision", name="uq_events_aggregate_type_revision"
        ),
        sa.CheckConstraint(f"type IN ({TYPE_LIST})", name="ck_events_type"),
        sa.CheckConstraint("schema_version = '2.1'", name="ck_events_schema_version"),
        sa.CheckConstraint("aggregate_revision >= 1", name="ck_events_aggregate_revision"),
    )
    op.create_index("ix_events_project_seq", "events", ["project_id", "seq"])


def downgrade() -> None:
    op.drop_index("ix_events_project_seq", table_name="events")
    op.drop_table("events")

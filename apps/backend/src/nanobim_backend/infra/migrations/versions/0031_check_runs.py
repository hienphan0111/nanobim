"""Check runs and their findings.

Adds ``uq_jobs_tenant_project_id`` so a run can reference its job with a composite key (DATA-11).

Revision ID: 0031
Revises: 0030
Create Date: 2026-11-28
"""

import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0031"
down_revision: str | None = "0030"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def upgrade() -> None:
    op.create_unique_constraint(
        "uq_jobs_tenant_project_id", "jobs", ["tenant_id", "project_id", "id"]
    )
    op.create_table(
        "check_runs",
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("id"),
        _uuid("snapshot_id"),
        _uuid("ruleset_version_id"),
        sa.Column("scope_hash", sa.CHAR(64), nullable=False),
        sa.Column("coverage", postgresql.JSONB(), nullable=True),
        sa.Column("rule_summaries", postgresql.JSONB(), nullable=True),
        sa.Column("finding_count", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        _uuid("created_by"),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.PrimaryKeyConstraint("tenant_id", "project_id", "id", name="pk_check_runs"),
        sa.CheckConstraint("finding_count >= 0", name="ck_check_runs_finding_count"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "id"],
            ["jobs.tenant_id", "jobs.project_id", "jobs.id"],
            name="fk_check_runs_job",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "snapshot_id"],
            ["model_snapshots.tenant_id", "model_snapshots.project_id", "model_snapshots.id"],
            name="fk_check_runs_snapshot",
        ),
        sa.ForeignKeyConstraint(
            ["ruleset_version_id"], ["ruleset_versions.id"], name="fk_check_runs_ruleset_version"
        ),
        # DATA-11: same composite creator FK as model_snapshots (0029).
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_check_runs_creator",
        ),
    )
    op.create_index(
        "ix_check_runs_created",
        "check_runs",
        [
            "tenant_id",
            "project_id",
            sa.text("created_at DESC"),
            sa.text("id DESC"),
        ],
    )
    op.create_index(
        "ix_check_runs_snapshot", "check_runs", ["tenant_id", "project_id", "snapshot_id"]
    )
    # check_findings has no id column pointing outside its run: tenant/project/run_id are the
    # composite FK to check_runs, and rule_version_id is a rule identity snapshot, not a reference.
    op.create_table(
        "check_findings",
        _uuid("tenant_id"),
        _uuid("project_id"),
        _uuid("run_id"),
        sa.Column("ordinal", sa.BigInteger(), nullable=False),
        _uuid("id"),
        _uuid("rule_version_id"),
        sa.Column("rule_id", sa.Text(), nullable=False),
        sa.Column("rule_version", sa.Integer(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("severity", sa.Text(), nullable=False),
        sa.Column("element_unique_id", sa.Text(), nullable=False),
        sa.Column("document_key", sa.Text(), nullable=False),
        sa.Column("actual", postgresql.JSONB(), nullable=False),
        sa.Column("expected", sa.Text(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=True),
        sa.Column("related_unique_ids", postgresql.JSONB(), nullable=False),
        sa.PrimaryKeyConstraint(
            "tenant_id", "project_id", "run_id", "ordinal", name="pk_check_findings"
        ),
        sa.UniqueConstraint("tenant_id", "project_id", "id", name="uq_check_findings_scope_id"),
        sa.CheckConstraint("status IN ('FAIL','NOT_EVALUATED')", name="ck_check_findings_status"),
        sa.CheckConstraint("ordinal >= 0", name="ck_check_findings_ordinal"),
        sa.CheckConstraint(
            "jsonb_array_length(related_unique_ids) <= 20", name="ck_check_findings_related"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id", "run_id"],
            ["check_runs.tenant_id", "check_runs.project_id", "check_runs.id"],
            name="fk_check_findings_run",
            ondelete="CASCADE",
        ),
    )


def downgrade() -> None:
    op.drop_table("check_findings")
    op.drop_index("ix_check_runs_snapshot", table_name="check_runs")
    op.drop_index("ix_check_runs_created", table_name="check_runs")
    op.drop_table("check_runs")
    op.drop_constraint("uq_jobs_tenant_project_id", "jobs", type_="unique")

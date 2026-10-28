"""Immutable project config versions, backfilled with sequence 1 for every project.

Revision ID: 0024
Revises: 0023
Create Date: 2026-10-28
"""

import uuid
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0024"
down_revision: str | None = "0023"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Frozen at this revision: the registry defaults as a resolved ``values`` array and the
# ``effective_hash`` (sha256 of its canonical JSON) of that array. Never import app code here.
DEFAULT_VALUES = (
    '[{"key":"rounding.area.decimals","origin":"TENANT_DEFAULT","value":2},'
    '{"key":"rounding.length.decimals","origin":"TENANT_DEFAULT","value":0},'
    '{"key":"rounding.mode","origin":"TENANT_DEFAULT","value":"HALF_UP"},'
    '{"key":"rounding.volume.decimals","origin":"TENANT_DEFAULT","value":3}]'
)
DEFAULT_HASH = "0b963cf464417dee58e63ed569b76aecfd8d69891c51a2908aae314d5e0105da"


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def _ts(name: str) -> sa.Column[datetime]:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())


def upgrade() -> None:
    op.create_table(
        "project_config_versions",
        _uuid("tenant_id"),
        _uuid("project_id"),
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("sequence", sa.Integer(), nullable=False),
        sa.Column("values", postgresql.JSONB(), nullable=False),
        sa.Column("effective_hash", sa.Text(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False),
        _uuid("created_by"),
        _ts("created_at"),
        sa.CheckConstraint("sequence >= 1", name="ck_project_config_versions_sequence"),
        sa.CheckConstraint(
            "effective_hash ~ '^[a-f0-9]{64}$'", name="ck_project_config_versions_hash"
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "project_id"],
            ["projects.tenant_id", "projects.id"],
            name="fk_project_config_versions_project",
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "created_by"],
            ["users.tenant_id", "users.id"],
            name="fk_project_config_versions_creator",
        ),
        sa.UniqueConstraint(
            "tenant_id", "project_id", "sequence", name="uq_project_config_versions_sequence"
        ),
    )
    op.execute(
        "CREATE FUNCTION project_config_versions_append_only() RETURNS trigger "
        "LANGUAGE plpgsql AS $$ "
        "BEGIN RAISE EXCEPTION 'project_config_versions is append-only' "
        "USING ERRCODE = 'integrity_constraint_violation'; "
        "END $$"
    )
    op.execute(
        "CREATE TRIGGER project_config_versions_append_only BEFORE UPDATE OR DELETE "
        "ON project_config_versions FOR EACH ROW "
        "EXECUTE FUNCTION project_config_versions_append_only()"
    )
    op.get_bind().execute(
        sa.text(
            'INSERT INTO project_config_versions (tenant_id, project_id, id, sequence, "values", '
            "effective_hash, reason, created_by) "
            "SELECT tenant_id, id, gen_random_uuid(), 1, CAST(:values AS jsonb), :hash, "
            "'initial', owner_id FROM projects"
        ),
        {"values": DEFAULT_VALUES, "hash": DEFAULT_HASH},
    )


def downgrade() -> None:
    op.execute("DROP TRIGGER project_config_versions_append_only ON project_config_versions")
    op.execute("DROP FUNCTION project_config_versions_append_only()")
    op.drop_table("project_config_versions")

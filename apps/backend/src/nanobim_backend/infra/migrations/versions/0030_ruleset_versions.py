"""System ruleset versions, seeded with the baseline ruleset.

The baseline literal below is copied from docs/prd/contracts/examples/ruleset-version.baseline.json;
migrations never read repo files at runtime.

Revision ID: 0030
Revises: 0029
Create Date: 2026-11-27
"""

import json
import uuid
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0030"
down_revision: str | None = "0029"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

BASELINE_ID = uuid.UUID("00000000-0000-4000-8000-0000000005a0")
BASELINE_RULES = json.loads(
    r"""
[
    {
        "ruleVersionId": "00000000-0000-4000-8000-0000000005a1",
        "ruleId": "mark-bat-buoc",
        "version": 1,
        "title": "Mark không được để trống",
        "message": "Phần tử chưa có Mark.",
        "severity": "HIGH",
        "check": {
            "kind": "REQUIRED",
            "field": "builtin:ALL_MODEL_MARK"
        }
    },
    {
        "ruleVersionId": "00000000-0000-4000-8000-0000000005a2",
        "ruleId": "mark-khong-trung",
        "version": 1,
        "title": "Mark không được trùng",
        "message": "Mark bị trùng với phần tử khác.",
        "severity": "HIGH",
        "check": {
            "kind": "UNIQUE",
            "field": "builtin:ALL_MODEL_MARK"
        }
    },
    {
        "ruleVersionId": "00000000-0000-4000-8000-0000000005a3",
        "ruleId": "mark-dinh-dang",
        "version": 1,
        "title": "Mark theo dạng ABC-123",
        "message": "Mark không theo dạng ABC-123.",
        "severity": "MEDIUM",
        "check": {
            "kind": "PATTERN",
            "field": "builtin:ALL_MODEL_MARK",
            "pattern": "[A-Z]{1,4}-\\d{1,4}"
        }
    }
]
"""
)


def upgrade() -> None:
    table = op.create_table(
        "ruleset_versions",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True),
        sa.Column("ruleset_id", sa.Text(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("source", sa.Text(), nullable=False),
        sa.Column("rules", postgresql.JSONB(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.CheckConstraint("source = 'SYSTEM_BASELINE'", name="ruleset_versions_source_check"),
        sa.CheckConstraint("version >= 1", name="ruleset_versions_version_check"),
        sa.UniqueConstraint("ruleset_id", "version", name="ruleset_versions_ruleset_version_key"),
    )
    op.bulk_insert(
        table,
        [
            {
                "id": BASELINE_ID,
                "ruleset_id": "co-ban",
                "version": 1,
                "title": "Bộ quy tắc cơ bản",
                "source": "SYSTEM_BASELINE",
                "rules": BASELINE_RULES,
            }
        ],
    )


def downgrade() -> None:
    op.drop_table("ruleset_versions")

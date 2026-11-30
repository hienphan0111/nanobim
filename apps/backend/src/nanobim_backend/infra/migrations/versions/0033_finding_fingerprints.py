"""Add finding fingerprints to check findings and issues.

Revision ID: 0033
Revises: 0032
Create Date: 2026-11-30
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0033"
down_revision: str | None = "0032"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

FINDINGS_INDEX = "ix_check_findings_fingerprint"
ISSUES_INDEX = "ix_issues_finding_fingerprint"

# Must equal ``domain.rules.findings.finding_fingerprint`` bit for bit.
BACKFILL = r"""
UPDATE check_findings f SET fingerprint = encode(sha256(convert_to(
    f.rule_id || E'\x1f' || f.rule_version::text || E'\x1f' || s.binding_id::text
    || E'\x1f' || coalesce(f.document_key, '') || E'\x1f' || f.element_unique_id, 'UTF8')), 'hex')
FROM check_runs r JOIN model_snapshots s
  ON s.tenant_id = r.tenant_id AND s.project_id = r.project_id AND s.id = r.snapshot_id
WHERE r.tenant_id = f.tenant_id AND r.project_id = f.project_id AND r.id = f.run_id
"""


def upgrade() -> None:
    op.add_column("check_findings", sa.Column("fingerprint", sa.CHAR(64), nullable=True))
    op.execute(BACKFILL)
    op.alter_column("check_findings", "fingerprint", nullable=False)
    op.create_index(FINDINGS_INDEX, "check_findings", ["tenant_id", "project_id", "fingerprint"])
    op.add_column("issues", sa.Column("finding_fingerprint", sa.CHAR(64), nullable=True))
    op.create_index(
        ISSUES_INDEX,
        "issues",
        ["tenant_id", "project_id", "finding_fingerprint"],
        postgresql_where=sa.text("finding_fingerprint IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index(ISSUES_INDEX, table_name="issues")
    op.drop_column("issues", "finding_fingerprint")
    op.drop_index(FINDINGS_INDEX, table_name="check_findings")
    op.drop_column("check_findings", "fingerprint")

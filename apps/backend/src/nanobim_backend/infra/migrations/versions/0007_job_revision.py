"""Job revision for ETags, bumped by a trigger on client-visible changes.

Revision ID: 0007
Revises: 0006
Create Date: 2026-10-21
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0007"
down_revision: str | None = "0006"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "jobs", sa.Column("revision", sa.BigInteger(), nullable=False, server_default="1")
    )
    # Lease/heartbeat-only updates leave these columns untouched, so they do not bump.
    op.execute(
        """
        CREATE FUNCTION jobs_bump_revision() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.state IS DISTINCT FROM OLD.state
               OR NEW.progress IS DISTINCT FROM OLD.progress
               OR NEW.result_ref IS DISTINCT FROM OLD.result_ref
               OR NEW.error IS DISTINCT FROM OLD.error
               OR NEW.cancel_requested_at IS DISTINCT FROM OLD.cancel_requested_at THEN
                NEW.revision = OLD.revision + 1;
            ELSE
                NEW.revision = OLD.revision;
            END IF;
            RETURN NEW;
        END
        $$
        """
    )
    op.execute(
        "CREATE TRIGGER jobs_bump_revision BEFORE UPDATE ON jobs "
        "FOR EACH ROW EXECUTE FUNCTION jobs_bump_revision()"
    )
    op.create_index("ix_jobs_project_state_created", "jobs", ["project_id", "state", "created_at"])


def downgrade() -> None:
    op.drop_index("ix_jobs_project_state_created", table_name="jobs")
    op.execute("DROP TRIGGER jobs_bump_revision ON jobs")
    op.execute("DROP FUNCTION jobs_bump_revision()")
    op.drop_column("jobs", "revision")

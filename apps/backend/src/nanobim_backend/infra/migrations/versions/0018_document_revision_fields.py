"""Document revision owner, effective date, external URL and creator.

Revision ID: 0018
Revises: 0017
Create Date: 2026-10-23
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0018"
down_revision: str | None = "0017"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "document_revisions", sa.Column("owner_id", postgresql.UUID(as_uuid=True), nullable=True)
    )
    op.add_column("document_revisions", sa.Column("effective_date", sa.Date(), nullable=True))
    op.add_column("document_revisions", sa.Column("external_url", sa.Text(), nullable=True))
    op.add_column(
        "document_revisions", sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=True)
    )
    op.create_foreign_key(
        "fk_document_revisions_owner",
        "document_revisions",
        "users",
        ["tenant_id", "owner_id"],
        ["tenant_id", "id"],
    )
    op.create_foreign_key(
        "fk_document_revisions_creator",
        "document_revisions",
        "users",
        ["tenant_id", "created_by"],
        ["tenant_id", "id"],
    )
    op.create_check_constraint(
        "ck_document_revisions_external_url",
        "document_revisions",
        "external_url IS NULL OR external_url LIKE 'https://%'",
    )


def downgrade() -> None:
    op.drop_constraint("ck_document_revisions_external_url", "document_revisions", type_="check")
    op.drop_constraint("fk_document_revisions_creator", "document_revisions", type_="foreignkey")
    op.drop_constraint("fk_document_revisions_owner", "document_revisions", type_="foreignkey")
    for column in ("created_by", "external_url", "effective_date", "owner_id"):
        op.drop_column("document_revisions", column)

"""Devices: enrolled desktop agents and their hashed credentials.

Revision ID: 0021
Revises: 0020
Create Date: 2026-10-24
"""

import uuid
from collections.abc import Sequence
from datetime import datetime

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0021"
down_revision: str | None = "0020"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _uuid(name: str) -> sa.Column[uuid.UUID]:
    return sa.Column(name, postgresql.UUID(as_uuid=True), nullable=False)


def _ts(name: str, nullable: bool = False) -> sa.Column[datetime]:
    return sa.Column(name, sa.DateTime(timezone=True), nullable=nullable)


def upgrade() -> None:
    op.create_table(
        "devices",
        sa.Column("device_id", postgresql.UUID(as_uuid=True), primary_key=True),
        _uuid("tenant_id"),
        _uuid("user_id"),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("hostname", sa.Text()),
        sa.Column("os_build", sa.Text()),
        sa.Column("agent_build_hash", sa.Text()),
        sa.Column("adapter_lanes", postgresql.ARRAY(sa.Text()), nullable=False),
        sa.Column("credential_hash", postgresql.BYTEA()),
        _ts("credential_expires_at", nullable=True),
        _ts("enrolled_at"),
        _ts("last_seen"),
        _ts("revoked_at", nullable=True),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        sa.UniqueConstraint("tenant_id", "device_id", name="uq_devices_tenant_device"),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], name="fk_devices_tenant"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "user_id"], ["users.tenant_id", "users.id"], name="fk_devices_user"
        ),
        sa.CheckConstraint("status IN ('ACTIVE','REVOKED')", name="ck_devices_status"),
        sa.CheckConstraint(
            "hostname IS NULL OR char_length(hostname) BETWEEN 1 AND 255",
            name="ck_devices_hostname",
        ),
        sa.CheckConstraint(
            "os_build IS NULL OR char_length(os_build) BETWEEN 1 AND 128",
            name="ck_devices_os_build",
        ),
        sa.CheckConstraint(
            "agent_build_hash IS NULL OR agent_build_hash ~ '^[a-f0-9]{64}$'",
            name="ck_devices_agent_build_hash",
        ),
        sa.CheckConstraint(
            "(status = 'REVOKED') = (credential_hash IS NULL)", name="ck_devices_credential_revoked"
        ),
        sa.CheckConstraint(
            "(status = 'REVOKED') = (revoked_at IS NOT NULL)", name="ck_devices_revoked_at"
        ),
    )
    op.create_index("uq_devices_credential_hash", "devices", ["credential_hash"], unique=True)
    op.create_index(
        "ix_devices_listing", "devices", ["tenant_id", "user_id", "enrolled_at", "device_id"]
    )


def downgrade() -> None:
    op.drop_table("devices")

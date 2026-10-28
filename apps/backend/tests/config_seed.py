"""Raw-SQL fixtures that insert projects must also insert config sequence 1."""

from __future__ import annotations

import json
import uuid

from sqlalchemy import Connection, text

from nanobim_backend.domain.project_config import resolve
from nanobim_backend.domain.settings import effective_hash


def seed_config_head(conn: Connection, tenant_id: uuid.UUID, project_id: uuid.UUID) -> uuid.UUID:
    """Insert sequence 1 (defaults) for a raw-SQL project, created by a fresh tenant user.

    Returns the version id.
    """
    creator, version = uuid.uuid4(), uuid.uuid4()
    values = resolve({})
    conn.execute(
        text(
            "INSERT INTO users (id, tenant_id, oidc_issuer, oidc_subject, active) "
            "SELECT :u, id, oidc_issuer, :s, true FROM tenants WHERE id = :t"
        ),
        {"u": creator, "s": f"seed-{creator}", "t": tenant_id},
    )
    conn.execute(
        text(
            'INSERT INTO project_config_versions (tenant_id, project_id, id, sequence, "values", '
            "effective_hash, reason, created_by) "
            "VALUES (:t, :p, :i, 1, CAST(:v AS jsonb), :h, 'initial', :u)"
        ),
        {
            "t": tenant_id,
            "p": project_id,
            "i": version,
            "v": json.dumps(values),
            "h": effective_hash(values),
            "u": creator,
        },
    )
    return version

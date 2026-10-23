"""Operator CLI for project capability grants (until a grant operation is locked).

Usage: ``python -m nanobim_backend.infra.grants {grant|revoke} --issuer <url> --project-code <code>
--user-subject <sub> --capability technical.approve``

Idempotent: repeating a change exits 0 and writes nothing. Each real change appends one audit row
(``capability.granted`` / ``capability.revoked``) whose actor is the target user and whose entity is
the project. Exit codes: 0 success, 2 bad arguments, 3 tenant, project, user or active membership
not found (nothing is written).
"""

from __future__ import annotations

import argparse
import sys
import uuid
from collections.abc import Sequence

from sqlalchemy import text

from nanobim_backend.domain.capabilities import GRANTABLE
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine

ACTIONS = {"grant": "capability.granted", "revoke": "capability.revoked"}

_TENANT = text("SELECT id FROM tenants WHERE oidc_issuer = :issuer")
_PROJECT = text(
    "SELECT id, revision FROM projects WHERE tenant_id = :tenant AND code_normalized = :code "
    "FOR SHARE"
)
_USER = text("SELECT id FROM users WHERE tenant_id = :tenant AND oidc_subject = :subject")
# PY-9 lock order: project (FOR SHARE) -> membership -> grant rows -> audit last, as in
# manageMembers. FOR SHARE on the membership keeps a concurrent deactivation (which deletes the
# grants) from committing past us.
_MEMBERSHIP = text(
    "SELECT revision FROM project_memberships WHERE tenant_id = :tenant AND project_id = :project "
    "AND user_id = :user AND active FOR SHARE"
)
_GRANT = text(
    "INSERT INTO project_capability_grants (tenant_id, project_id, user_id, capability) "
    "VALUES (:tenant, :project, :user, :capability) ON CONFLICT DO NOTHING RETURNING 1"
)
_REVOKE = text(
    "DELETE FROM project_capability_grants WHERE tenant_id = :tenant AND project_id = :project "
    "AND user_id = :user AND capability = :capability RETURNING 1"
)
_AUDIT = text(
    "INSERT INTO audit_records (id, tenant_id, project_id, actor_id, action, entity_id, "
    "entity_revision, outcome, correlation_id) VALUES (:id, :tenant, :project, :user, :action, "
    ":project, :revision, 'SUCCEEDED', :correlation)"
)


class NotFoundError(Exception):
    """The tenant, project, user or active membership does not exist."""


def change_grant(
    url: str, action: str, issuer: str, project_code: str, subject: str, capability: str
) -> bool:
    """Apply ``grant`` or ``revoke``; return whether a row changed. Raises ``NotFoundError``."""
    engine = make_engine(url)
    try:
        with engine.begin() as conn:
            tenant = conn.execute(_TENANT, {"issuer": issuer}).scalar_one_or_none()
            if tenant is None:
                raise NotFoundError("tenant")
            project = conn.execute(
                _PROJECT, {"tenant": tenant, "code": project_code.strip().casefold()}
            ).one_or_none()
            if project is None:
                raise NotFoundError("project")
            user = conn.execute(_USER, {"tenant": tenant, "subject": subject}).scalar_one_or_none()
            if user is None:
                raise NotFoundError("user")
            scope = {"tenant": tenant, "project": project.id, "user": user}
            membership = conn.execute(_MEMBERSHIP, scope).one_or_none()
            if membership is None:
                raise NotFoundError("membership")
            statement = _GRANT if action == "grant" else _REVOKE
            changed = conn.execute(statement, {**scope, "capability": capability}).first()
            if changed is None:
                return False
            conn.execute(
                _AUDIT,
                {
                    **scope,
                    "id": uuid.uuid4(),
                    "action": ACTIONS[action],
                    "revision": project.revision,
                    "correlation": uuid.uuid4(),
                },
            )
            return True
    finally:
        engine.dispose()


def main(argv: Sequence[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    usage = (
        "usage: python -m nanobim_backend.infra.grants {grant|revoke} --issuer <url> "
        "--project-code <code> --user-subject <sub> --capability <capability>"
    )
    if not args or args[0] not in ACTIONS:
        print(usage, file=sys.stderr)
        return 2
    parser = argparse.ArgumentParser(prog=args[0], add_help=False, exit_on_error=False)
    for flag in ("--issuer", "--project-code", "--user-subject", "--capability"):
        parser.add_argument(flag, required=True)
    try:
        ns = parser.parse_args(args[1:])
    except (argparse.ArgumentError, SystemExit):
        print(usage, file=sys.stderr)
        return 2
    if ns.capability not in GRANTABLE:
        print(f"{args[0]}: capability must be one of {sorted(GRANTABLE)}", file=sys.stderr)
        return 2
    if not ns.project_code.strip() or not ns.user_subject:
        print(f"{args[0]}: --project-code and --user-subject must not be empty", file=sys.stderr)
        return 2
    try:
        changed = change_grant(
            Settings.from_env().database_url,
            args[0],
            ns.issuer,
            ns.project_code,
            ns.user_subject,
            ns.capability,
        )
    except NotFoundError as exc:
        print(f"{args[0]}: {exc} not found", file=sys.stderr)
        return 3
    print(f"{ACTIONS[args[0]]}" if changed else "unchanged")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

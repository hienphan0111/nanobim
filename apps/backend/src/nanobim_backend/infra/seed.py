"""Dev bootstrap: ensure a tenant exists for an OIDC issuer.

Usage: ``python -m nanobim_backend.infra.seed seed-tenant --issuer <url> [--name <text>]``

Idempotent and safe to run concurrently: the tenant is inserted with ``ON CONFLICT (oidc_issuer)
DO NOTHING`` and the id (existing or new) is printed to stdout. An existing tenant is left as is,
including its ``name``.
"""

from __future__ import annotations

import argparse
import sys
import uuid
from collections.abc import Sequence
from urllib.parse import urlsplit

from sqlalchemy import text

from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine

_INSERT = text(
    "INSERT INTO tenants (id, oidc_issuer, name) VALUES (:id, :issuer, :name) "
    "ON CONFLICT (oidc_issuer) DO NOTHING"
)
_SELECT = text("SELECT id FROM tenants WHERE oidc_issuer = :issuer")


def validate_issuer(issuer: str) -> str | None:
    """Return a problem description, or ``None`` when ``issuer`` is acceptable."""
    if not issuer.startswith("https://"):
        return "issuer must be an absolute https:// URL"
    # urlsplit silently removes some control characters; never seed a different literal iss.
    if any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in issuer):
        return "issuer must not contain whitespace or control characters"
    try:
        parts = urlsplit(issuer)
        parts.port  # noqa: B018 - raises ValueError on a malformed port
    except ValueError:
        return "issuer is not a valid URL"
    if not parts.hostname:
        return "issuer must be an absolute https:// URL with a host"
    if issuer.endswith("/"):
        return "issuer must not have a trailing slash (it must match the token iss exactly)"
    return None


def seed_tenant(url: str, issuer: str, name: str | None) -> uuid.UUID:
    """Insert the tenant for ``issuer`` if absent and return its id."""
    engine = make_engine(url)
    try:
        with engine.begin() as conn:
            conn.execute(_INSERT, {"id": uuid.uuid4(), "issuer": issuer, "name": name})
            tenant_id: object = conn.execute(_SELECT, {"issuer": issuer}).scalar_one()
        return uuid.UUID(str(tenant_id))
    finally:
        engine.dispose()


def main(argv: Sequence[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    usage = "usage: python -m nanobim_backend.infra.seed seed-tenant --issuer <url> [--name <text>]"
    if not args or args[0] != "seed-tenant":
        print(usage, file=sys.stderr)
        return 2
    parser = argparse.ArgumentParser(prog="seed-tenant", add_help=False, exit_on_error=False)
    parser.add_argument("--issuer", required=True)
    parser.add_argument("--name", default=None)
    try:
        ns = parser.parse_args(args[1:])
    except (argparse.ArgumentError, SystemExit):
        print(usage, file=sys.stderr)
        return 2
    problem = validate_issuer(ns.issuer)
    if problem is not None:
        print(f"seed-tenant: {problem}: {ns.issuer!r}", file=sys.stderr)
        return 2
    print(seed_tenant(Settings.from_env().database_url, ns.issuer, ns.name))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

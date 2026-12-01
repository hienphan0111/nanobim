"""Dev bootstrap: ensure a tenant exists for an OIDC issuer, and load a family catalog.

Usage:
    ``python -m nanobim_backend.infra.seed seed-tenant --issuer <url> [--name <text>]``
    ``python -m nanobim_backend.infra.seed seed-families --issuer <url> --file <path>``
    ``python -m nanobim_backend.infra.seed ensure-bucket``

``ensure-bucket`` creates ``NANOBIM_OBJECT_STORE_BUCKET`` when missing (exit 0 when it exists,
1 with a message on stderr when the store is unreachable or refuses the request).

Idempotent and safe to run concurrently: the tenant is inserted with ``ON CONFLICT (oidc_issuer)
DO NOTHING`` and the id (existing or new) is printed to stdout. An existing tenant is left as is,
including its ``name``.

``seed-families`` validates the whole JSON file first (exit 2, nothing written), then inserts the
revisions and types of the issuer's existing tenant in one transaction with ``ON CONFLICT (id) DO
NOTHING``. A conflict with a different current revision of the same family rolls everything back
and exits 1.
"""

from __future__ import annotations

import argparse
import json
import sys
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Protocol
from urllib.parse import urlsplit

from botocore.exceptions import BotoCoreError, ClientError
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.object_store_s3 import S3ObjectStore

_INSERT = text(
    "INSERT INTO tenants (id, oidc_issuer, name) VALUES (:id, :issuer, :name) "
    "ON CONFLICT (oidc_issuer) DO NOTHING"
)
_SELECT = text("SELECT id FROM tenants WHERE oidc_issuer = :issuer")
_INSERT_REVISION = text(
    "INSERT INTO family_revisions (tenant_id, id, family_id, catalog_id, name, category, "
    "discipline, qa_state, revit_major, is_current) VALUES "
    "(:tenant_id, :id, :family_id, :catalog_id, :name, :category, :discipline, :qa_state, "
    ":revit_major, :is_current) ON CONFLICT (id) DO NOTHING"
)
# Only attach types to a revision owned by this tenant: a revision id taken by another tenant
# is skipped together with its types.
_INSERT_TYPE = text(
    "INSERT INTO family_types (tenant_id, id, family_revision_id, name) "
    "SELECT :tenant_id, :id, :revision_id, :name WHERE EXISTS "
    "(SELECT 1 FROM family_revisions WHERE tenant_id = :tenant_id AND id = :revision_id) "
    "ON CONFLICT (id) DO NOTHING"
)

_MISSING_BUCKET = {"404", "NoSuchBucket", "NotFound"}
_BUCKET_EXISTS = {"BucketAlreadyOwnedByYou", "BucketAlreadyExists"}
_QA_STATES = ("PENDING", "APPROVED", "REJECTED")
_KEYS = frozenset(
    {
        "familyId",
        "revisionId",
        "catalogId",
        "name",
        "category",
        "discipline",
        "qaState",
        "revitMajor",
        "isCurrent",
        "types",
    }
)


class FamilyFileError(Exception):
    """The family seed file is invalid."""


@dataclass(frozen=True)
class _TypeRecord:
    id: uuid.UUID
    name: str


@dataclass(frozen=True)
class _RevisionRecord:
    family_id: uuid.UUID
    revision_id: uuid.UUID
    catalog_id: uuid.UUID
    name: str
    category: str
    discipline: str | None
    qa_state: str
    revit_major: int
    is_current: bool
    types: tuple[_TypeRecord, ...]


def _uuid_field(where: str, value: object) -> uuid.UUID:
    if isinstance(value, str):
        try:
            return uuid.UUID(value)
        except ValueError:
            pass
    raise FamilyFileError(f"{where}: must be a uuid string")


def _text_field(where: str, value: object) -> str:
    if not isinstance(value, str) or not value.strip():
        raise FamilyFileError(f"{where}: must be a non-empty string")
    return value


def _parse_record(index: int, raw: object) -> _RevisionRecord:
    at = f"[{index}]"
    if not isinstance(raw, dict):
        raise FamilyFileError(f"{at}: must be an object")
    keys = set(raw)
    for key in sorted(_KEYS - keys):
        raise FamilyFileError(f"{at}.{key}: missing")
    for key in sorted(keys - _KEYS):
        raise FamilyFileError(f"{at}.{key}: unknown key")
    qa_state = raw["qaState"]
    if not isinstance(qa_state, str) or qa_state not in _QA_STATES:
        raise FamilyFileError(f"{at}.qaState: must be one of {', '.join(_QA_STATES)}")
    major = raw["revitMajor"]
    if isinstance(major, bool) or not isinstance(major, int) or major < 2020:
        raise FamilyFileError(f"{at}.revitMajor: must be an integer >= 2020")
    is_current = raw["isCurrent"]
    if not isinstance(is_current, bool):
        raise FamilyFileError(f"{at}.isCurrent: must be a boolean")
    discipline = raw["discipline"]
    if discipline is not None and not isinstance(discipline, str):
        raise FamilyFileError(f"{at}.discipline: must be a string or null")
    raw_types = raw["types"]
    if not isinstance(raw_types, list):
        raise FamilyFileError(f"{at}.types: must be an array")
    types: list[_TypeRecord] = []
    for t_index, raw_type in enumerate(raw_types):
        t_at = f"{at}.types[{t_index}]"
        if not isinstance(raw_type, dict) or set(raw_type) != {"id", "name"}:
            raise FamilyFileError(f"{t_at}: must be an object with exactly id and name")
        types.append(
            _TypeRecord(
                _uuid_field(f"{t_at}.id", raw_type["id"]),
                _text_field(f"{t_at}.name", raw_type["name"]),
            )
        )
    return _RevisionRecord(
        family_id=_uuid_field(f"{at}.familyId", raw["familyId"]),
        revision_id=_uuid_field(f"{at}.revisionId", raw["revisionId"]),
        catalog_id=_uuid_field(f"{at}.catalogId", raw["catalogId"]),
        name=_text_field(f"{at}.name", raw["name"]),
        category=_text_field(f"{at}.category", raw["category"]),
        discipline=discipline,
        qa_state=qa_state,
        revit_major=major,
        is_current=is_current,
        types=tuple(types),
    )


def parse_family_file(content: str) -> list[_RevisionRecord]:
    """Validate the whole file; raise ``FamilyFileError`` naming the index and field."""
    try:
        data: object = json.loads(content)
    except ValueError as exc:
        raise FamilyFileError(f"invalid JSON: {exc}") from exc
    if not isinstance(data, list):
        raise FamilyFileError("top level must be an array")
    records: list[_RevisionRecord] = []
    revisions: set[uuid.UUID] = set()
    type_ids: set[uuid.UUID] = set()
    current: set[uuid.UUID] = set()
    for i, raw in enumerate(data):
        rec = _parse_record(i, raw)
        if rec.revision_id in revisions:
            raise FamilyFileError(f"[{i}].revisionId: duplicate within the file")
        revisions.add(rec.revision_id)
        for t_index, rec_type in enumerate(rec.types):
            if rec_type.id in type_ids:
                raise FamilyFileError(f"[{i}].types[{t_index}].id: duplicate within the file")
            type_ids.add(rec_type.id)
        if rec.is_current:
            if rec.family_id in current:
                raise FamilyFileError(f"[{i}].isCurrent: more than one current revision of family")
            current.add(rec.family_id)
        records.append(rec)
    return records


def seed_families(url: str, issuer: str, records: Sequence[_RevisionRecord]) -> tuple[int, int]:
    """Insert ``records`` into the tenant of ``issuer``; return (revisions, types) inserted.

    Raises ``LookupError`` when the issuer has no tenant and ``IntegrityError`` when a current
    revision conflicts with a different one (the transaction is rolled back).
    """
    engine = make_engine(url)
    try:
        with engine.begin() as conn:
            tenant_id = conn.execute(_SELECT, {"issuer": issuer}).scalar_one_or_none()
            if tenant_id is None:
                raise LookupError(issuer)
            revisions = types = 0
            for rec in records:
                revisions += conn.execute(
                    _INSERT_REVISION,
                    {
                        "tenant_id": tenant_id,
                        "id": rec.revision_id,
                        "family_id": rec.family_id,
                        "catalog_id": rec.catalog_id,
                        "name": rec.name,
                        "category": rec.category,
                        "discipline": rec.discipline,
                        "qa_state": rec.qa_state,
                        "revit_major": rec.revit_major,
                        "is_current": rec.is_current,
                    },
                ).rowcount
                for rec_type in rec.types:
                    types += conn.execute(
                        _INSERT_TYPE,
                        {
                            "tenant_id": tenant_id,
                            "id": rec_type.id,
                            "revision_id": rec.revision_id,
                            "name": rec_type.name,
                        },
                    ).rowcount
        return revisions, types
    finally:
        engine.dispose()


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


class BucketClient(Protocol):
    """The two S3 calls ``ensure_bucket`` needs (satisfied by a boto3 S3 client)."""

    def head_bucket(self, *, Bucket: str) -> object: ...

    def create_bucket(self, *, Bucket: str) -> object: ...


def ensure_bucket(client: BucketClient, bucket: str) -> bool:
    """Create ``bucket`` when missing; return True when it was created."""
    try:
        client.head_bucket(Bucket=bucket)
        return False
    except ClientError as exc:
        if str(exc.response.get("Error", {}).get("Code")) not in _MISSING_BUCKET:
            raise
    try:
        client.create_bucket(Bucket=bucket)
    except ClientError as exc:
        # Lost a race with a concurrent creator.
        if str(exc.response.get("Error", {}).get("Code")) not in _BUCKET_EXISTS:
            raise
        return False
    return True


def _ensure_bucket_main(client: BucketClient | None = None) -> int:
    settings = Settings.from_env()
    bucket = settings.object_store_bucket
    try:
        if client is None:
            client = S3ObjectStore.from_settings(settings).client
        created = ensure_bucket(client, bucket)
    except (BotoCoreError, ClientError) as exc:
        print(f"ensure-bucket: object store request failed: {exc}", file=sys.stderr)
        return 1
    print(f"bucket {bucket!r} {'created' if created else 'exists'}")
    return 0


def _seed_families_main(args: list[str], usage: str) -> int:
    parser = argparse.ArgumentParser(prog="seed-families", add_help=False, exit_on_error=False)
    parser.add_argument("--issuer", required=True)
    parser.add_argument("--file", required=True)
    try:
        ns = parser.parse_args(args)
    except (argparse.ArgumentError, SystemExit):
        print(usage, file=sys.stderr)
        return 2
    problem = validate_issuer(ns.issuer)
    if problem is not None:
        print(f"seed-families: {problem}: {ns.issuer!r}", file=sys.stderr)
        return 2
    try:
        with open(ns.file, encoding="utf-8") as handle:
            content = handle.read()
    except (OSError, UnicodeDecodeError) as exc:
        print(f"seed-families: cannot read {ns.file!r}: {exc}", file=sys.stderr)
        return 2
    try:
        records = parse_family_file(content)
    except FamilyFileError as exc:
        print(f"seed-families: {exc}", file=sys.stderr)
        return 2
    try:
        revisions, types = seed_families(Settings.from_env().database_url, ns.issuer, records)
    except LookupError:
        print(
            f"seed-families: no tenant for issuer {ns.issuer!r}; run seed-tenant first",
            file=sys.stderr,
        )
        return 2
    except IntegrityError as exc:
        print(
            "seed-families: conflicts with an existing row (for example a different current "
            f"revision of the same family); nothing was written: {exc.orig}",
            file=sys.stderr,
        )
        return 1
    print(f"inserted {revisions} revisions, {types} types")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    usage = (
        "usage: python -m nanobim_backend.infra.seed seed-tenant --issuer <url> [--name <text>]\n"
        "       python -m nanobim_backend.infra.seed seed-families --issuer <url> --file <path>\n"
        "       python -m nanobim_backend.infra.seed ensure-bucket"
    )
    if args and args[0] == "seed-families":
        return _seed_families_main(args[1:], usage)
    if args and args[0] == "ensure-bucket":
        if len(args) > 1:
            print(usage, file=sys.stderr)
            return 2
        return _ensure_bucket_main()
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

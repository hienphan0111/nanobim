"""Shared leak scanning for sentinel tests: database columns, responses and log records."""

from __future__ import annotations

import base64
import hashlib
import logging
from collections.abc import Iterable

import httpx
from sqlalchemy import Engine, text

_TEXT_TYPES = ("text", "character varying", "character", "json", "jsonb", "bytea", "ARRAY")


def log_text(records: Iterable[logging.LogRecord]) -> str:
    return "\n".join(f"{r.getMessage()}\n{r.msg}\n{r.args}\n{r.exc_text}" for r in records)


def response_text(resp: httpx.Response) -> str:
    return resp.text + "\n" + "\n".join(f"{k}: {v}" for k, v in resp.headers.items())


def sha256_forms(secret: str) -> set[str]:
    """Plain sha256 of the UTF-8 secret as hex and as base64 in both alphabets."""
    raw = hashlib.sha256(secret.encode("utf-8")).digest()
    return {
        raw.hex(),
        base64.b64encode(raw).decode("ascii"),
        base64.urlsafe_b64encode(raw).decode("ascii"),
        base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii"),
    }


def key_forms(secret: str) -> set[str]:
    """The secret itself, its base64 and its plain sha256 forms."""
    return {secret, base64.b64encode(secret.encode("utf-8")).decode("ascii"), *sha256_forms(secret)}


def scanned_columns(engine: Engine) -> list[tuple[str, str, str]]:
    """(table, column, data_type) of every text, bytea, json(b) and array column in public."""
    with engine.begin() as conn:
        rows = conn.execute(
            text(
                "SELECT c.table_name, c.column_name, c.data_type "
                "FROM information_schema.columns c "
                "JOIN information_schema.tables t "
                "ON t.table_schema = c.table_schema AND t.table_name = c.table_name "
                "WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' "
                "ORDER BY c.table_name, c.ordinal_position"
            )
        ).all()
    return [(r[0], r[1], r[2]) for r in rows if r[2] in _TEXT_TYPES]


def columns_containing(engine: Engine, needles: Iterable[str]) -> set[tuple[str, str, str]]:
    """(table, column, needle) where a needle occurs in any row of any scanned column.

    bytea values are checked as raw bytes (UTF-8 needle, and a hex needle decoded to the digest)
    and as their hex encoding.
    """
    wanted = list(needles)
    found: set[tuple[str, str, str]] = set()
    with engine.begin() as conn:
        for table, column, dtype in scanned_columns(engine):
            quote = engine.dialect.identifier_preparer.quote_identifier
            ident = f"public.{quote(table)}"
            # Keep binary array elements as bytes; PostgreSQL's array text representation
            # hex-encodes them, hiding a planted plaintext key.
            cast = "" if dtype in ("bytea", "ARRAY") else "::text"
            values: Iterable[object] = conn.execute(
                text(f"SELECT {quote(column)}{cast} FROM {ident}")
            ).scalars()
            for value in values:
                found.update((table, column, n) for n in wanted if _contains(value, n))
    return found


def tables_containing(engine: Engine, needles: Iterable[str]) -> set[tuple[str, str]]:
    """Table-level view of the same scanner for device sentinel tests."""
    return {(table, needle) for table, _, needle in columns_containing(engine, needles)}


def _contains(value: object, needle: str) -> bool:
    if value is None:
        return False
    if isinstance(value, (list, tuple)):
        return any(_contains(item, needle) for item in value)
    if isinstance(value, (bytes, memoryview)):
        blob = bytes(value)
        return needle.encode("utf-8") in blob or (_is_hex(needle) and needle.lower() in blob.hex())
    return needle in str(value)


def _is_hex(value: str) -> bool:
    try:
        bytes.fromhex(value)
    except ValueError:
        return False
    return len(value) % 2 == 0

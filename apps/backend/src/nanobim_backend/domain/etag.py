"""Strong ETag construction and If-Match comparison (pure, no framework)."""

from __future__ import annotations

import base64
import hashlib
import hmac


def make_etag(resource_kind: str, resource_id: str, revision: int) -> str:
    """Strong, quoted, opaque ETag for one revision of one resource.

    The value is base64url(SHA-256) over unit-separator-joined kind/id/revision, so it is
    deterministic, changes with every revision and reveals neither the id nor the revision.
    """
    material = "\x1f".join((resource_kind, resource_id, str(revision))).encode()
    digest = hashlib.sha256(material).digest()
    return '"' + base64.urlsafe_b64encode(digest).decode().rstrip("=") + '"'


def _is_strong_single(value: str) -> bool:
    return (
        len(value) > 2
        and value.startswith('"')
        and value.endswith('"')
        and '"' not in value[1:-1]
        and "," not in value
    )


def matches(if_match_header: str, current_etag: str) -> bool:
    """True only if the header is exactly one strong value equal to ``current_etag``.

    Weak validators (``W/"…"``), ``*``, lists and empty values never match.
    """
    candidate = if_match_header.strip()
    if not _is_strong_single(candidate) or not _is_strong_single(current_etag):
        return False
    return hmac.compare_digest(candidate.encode(), current_etag.encode())

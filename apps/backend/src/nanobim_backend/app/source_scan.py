"""Decide ``READY`` or ``REJECTED`` for a quarantined upload by type and size (pure)."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Protocol

from nanobim_backend.domain.uploads import (
    ALLOWED_TYPES,
    MAGIC_SIGNATURES,
    extension_of,
    matches_signature,
)

__all__ = [
    "CONTENT_TYPE_MISMATCH",
    "PREFIX_BYTES",
    "SIZE_LIMIT_EXCEEDED",
    "TYPE_NOT_ALLOWED",
    "NoPdfInspector",
    "PdfInspector",
    "ScanVerdict",
    "classify",
]

READY = "READY"
REJECTED = "REJECTED"
TYPE_NOT_ALLOWED = "TYPE_NOT_ALLOWED"
CONTENT_TYPE_MISMATCH = "CONTENT_TYPE_MISMATCH"
SIZE_LIMIT_EXCEEDED = "SIZE_LIMIT_EXCEEDED"
PREFIX_BYTES = 8 * 1024


@dataclass(frozen=True)
class ScanVerdict:
    state: str
    reason_code: str | None
    detected_type: str | None


class PdfInspector(Protocol):
    """Seam for the PDF page manifest; the pypdf implementation comes later."""

    def page_manifest(self, object_key: str) -> Mapping[str, object] | None: ...


class NoPdfInspector:
    def page_manifest(self, object_key: str) -> Mapping[str, object] | None:
        return None


def _detect(prefix: bytes) -> str | None:
    return next((mime for mime in MAGIC_SIGNATURES if matches_signature(mime, prefix)), None)


def _reject(reason: str, detected: str | None = None) -> ScanVerdict:
    return ScanVerdict(REJECTED, reason, detected)


def classify(
    purpose: str,
    file_name: str,
    declared_mime: str,
    size_bytes: int,
    prefix: bytes,
    limit: int,
) -> ScanVerdict:
    """Check the extension against the purpose allowlist, the size against ``limit`` and the
    leading bytes against the extension's MIME type and the declared MIME type."""
    expected = ALLOWED_TYPES.get(purpose, {}).get(extension_of(file_name))
    if expected is None:
        return _reject(TYPE_NOT_ALLOWED)
    if size_bytes > limit:
        return _reject(SIZE_LIMIT_EXCEEDED)
    if declared_mime != expected or not matches_signature(expected, prefix):
        return _reject(CONTENT_TYPE_MISMATCH, _detect(prefix))
    return ScanVerdict(READY, None, expected)

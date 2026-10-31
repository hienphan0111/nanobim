"""Decide ``READY`` or ``REJECTED`` for a quarantined upload by type and size (pure)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import BinaryIO, Protocol

from nanobim_backend.domain.uploads import (
    ALLOWED_TYPES,
    MAGIC_SIGNATURES,
    extension_of,
    matches_signature,
)

__all__ = [
    "CONTENT_TYPE_MISMATCH",
    "PDF_ENCRYPTED",
    "PDF_PARSE_TIMEOUT",
    "PDF_TOO_MANY_PAGES",
    "PDF_UNREADABLE",
    "PREFIX_BYTES",
    "SIZE_LIMIT_EXCEEDED",
    "TYPE_NOT_ALLOWED",
    "PdfFailure",
    "PdfInspector",
    "PdfManifest",
    "ScanVerdict",
    "classify",
]

QUARANTINED = "QUARANTINED"
PROCESSING = "PROCESSING"
READY = "READY"
REJECTED = "REJECTED"
AUDIT_REJECTED = "source.rejected"
SCAN_CANCELLED = "SCAN_CANCELLED"
SCAN_FAILED = "SCAN_FAILED"
TYPE_NOT_ALLOWED = "TYPE_NOT_ALLOWED"
CONTENT_TYPE_MISMATCH = "CONTENT_TYPE_MISMATCH"
SIZE_LIMIT_EXCEEDED = "SIZE_LIMIT_EXCEEDED"
PREFIX_BYTES = 8 * 1024
PDF_UNREADABLE = "PDF_UNREADABLE"
PDF_ENCRYPTED = "PDF_ENCRYPTED"
PDF_TOO_MANY_PAGES = "PDF_TOO_MANY_PAGES"
PDF_PARSE_TIMEOUT = "PDF_PARSE_TIMEOUT"


@dataclass(frozen=True)
class ScanVerdict:
    state: str
    reason_code: str | None
    detected_type: str | None


@dataclass(frozen=True)
class PdfManifest:
    """Per page: ``pageIndex`` (1-based), ``width``, ``height``, ``rotation`` and ``state``."""

    pages: tuple[dict[str, object], ...]

    def to_json(self) -> dict[str, object]:
        return {"pages": [dict(page) for page in self.pages]}


@dataclass(frozen=True)
class PdfFailure:
    reason_code: str


class PdfInspector(Protocol):
    def inspect(self, fileobj: BinaryIO, max_pages: int) -> PdfManifest | PdfFailure: ...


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

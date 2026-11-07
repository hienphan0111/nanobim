"""Upload purposes, their type allowlists and size limits (pure)."""

from __future__ import annotations

from collections.abc import Mapping

from nanobim_backend.domain.sources import object_key_for

__all__ = [
    "ALLOWED_TYPES",
    "DEFAULT_UPLOAD_MAX_BYTES",
    "ISSUE_EVIDENCE_MAX_BYTES",
    "MAGIC_SIGNATURES",
    "PURPOSES",
    "UPLOAD_GRANT_TTL_SECONDS",
    "extension_of",
    "matches_signature",
    "object_key_for",
]

DEFAULT_UPLOAD_MAX_BYTES = 200 * 1024 * 1024
ISSUE_EVIDENCE_MAX_BYTES = 20 * 1024 * 1024
UPLOAD_GRANT_TTL_SECONDS = 15 * 60

PURPOSES = (
    "PROJECT_REFERENCE",
    "DESIGN_DOCUMENT",
    "ISSUE_EVIDENCE",
    "KNOWLEDGE",
    "FAMILY",
    "CAD",
)

_PDF = {".pdf": "application/pdf"}
_IMAGES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg"}

# purpose -> lowercase extension -> the one MIME type it may be sent as. Purposes without an
# entry are unsupported until their intake defines an allowlist.
ALLOWED_TYPES: Mapping[str, Mapping[str, str]] = {
    "DESIGN_DOCUMENT": _PDF,
    "ISSUE_EVIDENCE": _IMAGES,
    "PROJECT_REFERENCE": {**_PDF, **_IMAGES},
}

# MIME type -> leading bytes a genuine file starts with (used by the scan job).
MAGIC_SIGNATURES: Mapping[str, tuple[bytes, ...]] = {
    "application/pdf": (b"%PDF-",),
    "image/png": (b"\x89PNG\r\n\x1a\n",),
    "image/jpeg": (b"\xff\xd8\xff",),
}


def extension_of(file_name: str) -> str:
    """Lowercase extension including the dot, or ``""`` when there is none."""
    dot = file_name.rfind(".")
    return file_name[dot:].lower() if dot > 0 else ""


def matches_signature(mime_type: str, head: bytes) -> bool:
    return any(head.startswith(sig) for sig in MAGIC_SIGNATURES.get(mime_type, ()))

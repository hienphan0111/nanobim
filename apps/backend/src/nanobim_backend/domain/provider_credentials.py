"""Provider credential references and the AAD that binds a ciphertext to its row (stdlib only)."""

from __future__ import annotations

import re
import uuid

PROVIDER_KINDS = ("anthropic", "openai", "openai_compatible")

_REF_PREFIX = "cred_"
_REF_PATTERN = re.compile(
    r"cred_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
)


def credential_aad(tenant_id: uuid.UUID, credential_id: uuid.UUID, provider_kind: str) -> bytes:
    """``tenant_id.bytes || credential_id.bytes || ascii(provider_kind)``."""
    return tenant_id.bytes + credential_id.bytes + provider_kind.encode("ascii")


def format_ref(credential_id: uuid.UUID) -> str:
    return _REF_PREFIX + str(credential_id)


def parse_ref(raw: object) -> uuid.UUID | None:
    """The id for a lowercase canonical ``cred_<uuid4>``; anything else is ``None``."""
    if not isinstance(raw, str) or len(raw) > 100 or not _REF_PATTERN.fullmatch(raw):
        return None
    return uuid.UUID(raw[len(_REF_PREFIX) :])

"""Signed opaque keyset cursor (pure).

Token = base64url(no padding) of ``payload || tag`` where ``payload`` is versioned compact JSON
holding only the keyset position, and ``tag`` is HMAC-SHA256 over the payload plus the binding.
The binding (operation, tenant, caller, scope, filter hash, snapshot) is MAC input only, never
written into the token, so a cursor is rejected when replayed by another caller or filter.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
from dataclasses import dataclass

VERSION = 1
MAX_CURSOR_LENGTH = 1024
_TAG_BYTES = hashlib.sha256().digest_size
_KEY_CONTEXT = b"nanobim.cursor.v1"


class CursorInvalid(Exception):
    """The cursor is malformed, forged, or bound to a different caller/filter/snapshot."""


@dataclass(frozen=True)
class CursorBinding:
    operation_id: str
    tenant_id: str
    caller_id: str
    scope_id: str
    filter_hash: str
    snapshot_token: str | None


def _key(secret: str | bytes) -> bytes:
    raw = secret.encode() if isinstance(secret, str) else secret
    return hmac.new(raw, _KEY_CONTEXT, hashlib.sha256).digest()


def _mac(secret: str | bytes, payload: bytes, binding: CursorBinding) -> bytes:
    # Canonical JSON of the binding is unambiguous (no delimiter-collision between fields).
    bound = json.dumps(
        [
            binding.operation_id,
            binding.tenant_id,
            binding.caller_id,
            binding.scope_id,
            binding.filter_hash,
            binding.snapshot_token,
        ],
        separators=(",", ":"),
    ).encode()
    message = len(payload).to_bytes(4, "big") + payload + bound
    return hmac.new(_key(secret), message, hashlib.sha256).digest()


def encode_cursor(secret: str | bytes, binding: CursorBinding, position: tuple[str, ...]) -> str:
    payload = json.dumps({"v": VERSION, "p": list(position)}, separators=(",", ":")).encode()
    token = payload + _mac(secret, payload, binding)
    return base64.urlsafe_b64encode(token).rstrip(b"=").decode("ascii")


def decode_cursor(secret: str | bytes, token: str, binding: CursorBinding) -> tuple[str, ...]:
    if not token or len(token) > MAX_CURSOR_LENGTH or not token.isascii():
        raise CursorInvalid("cursor has invalid length")
    try:
        raw = base64.b64decode(
            token.replace("-", "+").replace("_", "/") + "=" * (-len(token) % 4), validate=True
        )
    except (binascii.Error, ValueError):
        raise CursorInvalid("cursor is not base64url") from None
    # Reject padding, the standard alphabet, and aliases with nonzero unused pad bits.
    if base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii") != token:
        raise CursorInvalid("cursor is not canonical base64url")
    if len(raw) <= _TAG_BYTES:
        raise CursorInvalid("cursor is truncated")
    payload, tag = raw[:-_TAG_BYTES], raw[-_TAG_BYTES:]
    if not hmac.compare_digest(tag, _mac(secret, payload, binding)):
        raise CursorInvalid("cursor signature mismatch")
    try:
        data = json.loads(payload)
    except ValueError:
        raise CursorInvalid("cursor payload is not JSON") from None
    if not isinstance(data, dict) or data.get("v") != VERSION:
        raise CursorInvalid("unknown cursor version")
    position = data.get("p")
    if not isinstance(position, list) or not all(isinstance(p, str) for p in position):
        raise CursorInvalid("cursor position is malformed")
    return tuple(position)

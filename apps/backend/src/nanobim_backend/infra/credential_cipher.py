"""AES-256-GCM credential cipher; subkeys are derived from the KEK with HKDF."""

from __future__ import annotations

import hashlib
import hmac
import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from nanobim_backend.app.ports import CredentialDecryptError

NONCE_BYTES = 12
_CIPHER_INFO = b"nanobim/credential-cipher/v1"
_FINGERPRINT_INFO = b"nanobim/idempotency-fingerprint/v1"


def _derive(kek: bytes, info: bytes) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=info).derive(kek)


class AesGcmCredentialCipher:
    """Encrypts with a fresh random nonce per call; keys never appear in ``repr`` or errors."""

    def __init__(self, kek: bytes, key_id: str) -> None:
        self.key_id = key_id
        self._aead = AESGCM(_derive(kek, _CIPHER_INFO))
        self._mac_key = _derive(kek, _FINGERPRINT_INFO)

    def __repr__(self) -> str:
        return f"AesGcmCredentialCipher(key_id={self.key_id!r})"

    def encrypt(self, plaintext: str, aad: bytes) -> tuple[bytes, bytes]:
        nonce = os.urandom(NONCE_BYTES)
        return self._aead.encrypt(nonce, plaintext.encode("utf-8"), aad), nonce

    def decrypt(self, ciphertext: bytes, nonce: bytes, aad: bytes) -> str:
        try:
            return self._aead.decrypt(nonce, ciphertext, aad).decode("utf-8")
        except (InvalidTag, ValueError):
            raise CredentialDecryptError("credential authentication failed") from None

    def fingerprint(self, plaintext: str) -> str:
        return hmac.new(self._mac_key, plaintext.encode("utf-8"), hashlib.sha256).hexdigest()

"""ES256 license signer backed by a P-256 private key in a PEM file."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path

import jwt
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import load_pem_private_key

from nanobim_backend.infra.config import ENV_PREFIX, ConfigError

KEY_VARIABLE = ENV_PREFIX + "LICENSE_SIGNING_KEY_FILE"


class Es256LicenseSigner:
    """Signs claims as a compact JWS; the key is never part of ``repr`` or errors."""

    def __init__(self, key: ec.EllipticCurvePrivateKey) -> None:
        self._key = key

    def __repr__(self) -> str:
        return "Es256LicenseSigner()"

    def sign(self, claims: Mapping[str, object]) -> str:
        return jwt.encode(dict(claims), self._key, algorithm="ES256", headers={"typ": "JWT"})


def load_license_signer(path: str | None) -> Es256LicenseSigner:
    """Load a P-256 EC private key; any problem is a ``ConfigError`` naming only the variable."""
    if not path:
        raise ConfigError((KEY_VARIABLE,))
    try:
        key = load_pem_private_key(Path(path).read_bytes(), password=None)
    except (OSError, ValueError, TypeError):
        raise ConfigError((KEY_VARIABLE,)) from None
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ConfigError((KEY_VARIABLE,))
    return Es256LicenseSigner(key)

"""HTTP ``SigningKeySource``: OIDC discovery + JWKS with a TTL cache and a bounded refetch rate."""

from __future__ import annotations

import json
import logging
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from http.client import HTTPException
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import jwt
from cryptography.hazmat.primitives.asymmetric.ec import EllipticCurvePublicKey
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPublicKey
from jwt.algorithms import ECAlgorithm, RSAAlgorithm

from nanobim_backend.app.ports import PublicKey, SigningKeysUnavailable

logger = logging.getLogger(__name__)

DEFAULT_TTL_SECONDS = 600.0
MIN_REFETCH_INTERVAL_SECONDS = 60.0
TIMEOUT_SECONDS = 5.0
MAX_RESPONSE_BYTES = 1_000_000
Fetch = Callable[[str, float], bytes]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None  # a redirect could downgrade HTTPS or leave the validated host


def urllib_fetch(url: str, timeout: float) -> bytes:
    opener = urllib.request.build_opener(_NoRedirect)
    with opener.open(url, timeout=timeout) as response:
        data: bytes = response.read(MAX_RESPONSE_BYTES + 1)
    if len(data) > MAX_RESPONSE_BYTES:
        raise ValueError("response too large")
    return data


def _allowed_url(url: str) -> bool:
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    if not parts.hostname:
        return False
    # Plain HTTP only for the loopback IP used by the local test server (not ``localhost``).
    return parts.scheme == "https" or (parts.scheme == "http" and parts.hostname == "127.0.0.1")


class HttpJwksKeySource:
    """Keys from ``jwks_uri`` in the discovery document of the configured issuer.

    ``discovery_url`` (optional) is only where discovery and JWKS are *fetched*; the discovery
    document's ``issuer`` must still equal ``issuer`` exactly. When it is given, the host of
    ``jwks_uri`` is rewritten to the discovery URL's host, because inside a container the
    advertised public host (e.g. ``localhost``) is not reachable.
    """

    def __init__(
        self,
        issuer: str,
        discovery_url: str | None = None,
        *,
        fetch: Fetch = urllib_fetch,
        clock: Callable[[], float] = time.monotonic,
        ttl_seconds: float = DEFAULT_TTL_SECONDS,
        min_refetch_seconds: float = MIN_REFETCH_INTERVAL_SECONDS,
        timeout_seconds: float = TIMEOUT_SECONDS,
    ) -> None:
        self._issuer = issuer
        self._rewrite_host = discovery_url is not None
        self._discovery_url = (
            discovery_url or issuer.rstrip("/") + "/.well-known/openid-configuration"
        )
        self._fetch = fetch
        self._clock = clock
        self._ttl = ttl_seconds
        self._min_refetch = min_refetch_seconds
        self._timeout = timeout_seconds
        self._keys: dict[str, PublicKey] = {}
        self._loaded_at: float | None = None
        self._attempted_at: float | None = None
        self._lock = threading.Lock()

    def get_key(self, kid: str) -> PublicKey | None:
        with self._lock:
            now = self._clock()
            fresh = self._loaded_at is not None and now - self._loaded_at < self._ttl
            if fresh and kid in self._keys:
                return self._keys[kid]
            if self._attempted_at is not None and now - self._attempted_at < self._min_refetch:
                if fresh:
                    return None  # unknown kid; do not hit the IdP again yet
                raise SigningKeysUnavailable("signing keys are not loaded")
            self._attempted_at = now
            self._keys = self._load()
            self._loaded_at = now
            return self._keys.get(kid)

    def _get_json(self, url: str) -> dict[str, Any]:
        try:
            data = json.loads(self._fetch(url, self._timeout))
        except (OSError, ValueError, urllib.error.URLError, HTTPException) as exc:
            logger.debug("jwks fetch failed class=%s", type(exc).__name__)
            raise SigningKeysUnavailable("fetch failed") from None
        if not isinstance(data, dict):
            raise SigningKeysUnavailable("unexpected document")
        return data

    def _load(self) -> dict[str, PublicKey]:
        if not _allowed_url(self._discovery_url):
            raise SigningKeysUnavailable("discovery url not allowed")
        discovery = self._get_json(self._discovery_url)
        if discovery.get("issuer") != self._issuer:
            raise SigningKeysUnavailable("discovery issuer mismatch")
        jwks_uri = discovery.get("jwks_uri")
        if not isinstance(jwks_uri, str):
            raise SigningKeysUnavailable("missing jwks_uri")
        if self._rewrite_host:
            base = urlsplit(self._discovery_url)
            try:
                parts = urlsplit(jwks_uri)
            except ValueError:
                raise SigningKeysUnavailable("malformed jwks_uri") from None
            jwks_uri = urlunsplit((base.scheme, base.netloc, parts.path, parts.query, ""))
        if not _allowed_url(jwks_uri):
            raise SigningKeysUnavailable("jwks_uri not allowed")
        document = self._get_json(jwks_uri)
        raw_keys = document.get("keys")
        if not isinstance(raw_keys, list):
            raise SigningKeysUnavailable("missing keys")
        keys: dict[str, PublicKey] = {}
        for jwk in raw_keys:
            parsed = _parse_jwk(jwk)
            if parsed is not None:
                keys[parsed[0]] = parsed[1]
        return keys


def _parse_jwk(jwk: Any) -> tuple[str, PublicKey] | None:
    if not isinstance(jwk, dict):
        return None
    kid = jwk.get("kid")
    if not isinstance(kid, str) or jwk.get("use", "sig") != "sig":
        return None
    try:
        if jwk.get("kty") == "RSA":
            key: object = RSAAlgorithm.from_jwk(json.dumps(jwk))
        elif jwk.get("kty") == "EC":
            key = ECAlgorithm.from_jwk(json.dumps(jwk))
        else:
            return None
    except (jwt.PyJWTError, ValueError, TypeError):
        return None
    if isinstance(key, RSAPublicKey | EllipticCurvePublicKey):
        return kid, key
    return None

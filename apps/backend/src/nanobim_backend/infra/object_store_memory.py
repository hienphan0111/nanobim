"""In-memory ``ObjectStore`` for tests: thread-safe, verifies SHA-256 on put."""

from __future__ import annotations

import base64
import hashlib
import threading
from collections.abc import Callable, Iterable, Mapping
from datetime import UTC, datetime, timedelta
from typing import BinaryIO
from urllib.parse import parse_qs, quote, unquote, urlsplit

from nanobim_backend.app.ports import (
    ChecksumMismatch,
    ObjectInfo,
    ObjectNotFound,
    ObjectStat,
    ObjectTooLarge,
)

CHUNK_SIZE = 1024 * 1024


class ObjectExists(Exception):
    """Objects are immutable: a key cannot be rewritten with different bytes."""


class PresignedRequestRejected(Exception):
    """The store would refuse a request made with a presigned URL (as S3 does)."""


class InMemoryObjectStore:
    """Implements ``nanobim_backend.app.ports.ObjectStore``."""

    def __init__(self, clock: Callable[[], datetime] | None = None, bucket: str = "memory") -> None:
        self._bucket = bucket
        self._clock = clock or (lambda: datetime.now(UTC))
        self._lock = threading.Lock()
        self._objects: dict[str, tuple[bytes, datetime]] = {}

    def put(self, key: str, data: bytes, sha256: str) -> None:
        if hashlib.sha256(data).hexdigest() != sha256.lower():
            raise ChecksumMismatch(key)
        with self._lock:
            existing = self._objects.get(key)
            if existing is not None:
                if existing[0] != data:
                    raise ObjectExists(key)
                return
            self._objects[key] = (data, self._clock())

    def get(self, key: str) -> bytes:
        with self._lock:
            if key not in self._objects:
                raise ObjectNotFound(key)
            return self._objects[key][0]

    def delete(self, key: str) -> None:
        with self._lock:
            self._objects.pop(key, None)

    def list(self, prefix: str) -> Iterable[ObjectInfo]:
        with self._lock:
            return [
                ObjectInfo(key, created, len(data))
                for key, (data, created) in sorted(self._objects.items())
                if key.startswith(prefix)
            ]

    def presign_put(
        self, key: str, *, content_type: str, sha256_hex: str, expires_in: timedelta
    ) -> str:
        checksum = base64.b64encode(bytes.fromhex(sha256_hex)).decode("ascii")
        return (
            self._presign("PUT", key, expires_in)
            + f"&content-type={quote(content_type, safe='')}"
            + f"&x-amz-checksum-sha256={quote(checksum, safe='')}"
        )

    def presign_get(self, key: str, *, expires_in: timedelta) -> str:
        return self._presign("GET", key, expires_in)

    def _presign(self, method: str, key: str, expires_in: timedelta) -> str:
        expires = int((self._clock() + expires_in).timestamp())
        seconds = int(expires_in.total_seconds())
        return (
            f"memory://{self._bucket}/{quote(key, safe='/')}"
            f"?method={method}&expires={expires}&X-Amz-Expires={seconds}"
        )

    def head(self, key: str) -> ObjectStat:
        data = self.get(key)
        return ObjectStat(len(data), hashlib.sha256(data).hexdigest())

    def read_into(self, key: str, fileobj: BinaryIO, *, max_bytes: int) -> int:
        data = self.get(key)
        total = 0
        for start in range(0, len(data), CHUNK_SIZE):
            chunk = data[start : start + CHUNK_SIZE]
            if total + len(chunk) > max_bytes:
                fileobj.write(chunk[: max_bytes - total])
                raise ObjectTooLarge(key)
            fileobj.write(chunk)
            total += len(chunk)
        return total

    def read_prefix(self, key: str, length: int) -> bytes:
        return self.get(key)[: max(length, 0)]

    def simulate_presigned_put(self, url: str, data: bytes, headers: Mapping[str, str]) -> None:
        """Test helper: apply a client ``PUT`` to a ``presign_put`` URL the way S3 would.

        The signed ``Content-Type`` and ``x-amz-checksum-sha256`` must be sent unchanged and the
        body must hash to the signed checksum; otherwise ``PresignedRequestRejected``.
        """
        parts = urlsplit(url)
        query = {k: v[0] for k, v in parse_qs(parts.query).items()}
        if parts.scheme != "memory" or parts.netloc != self._bucket or query.get("method") != "PUT":
            raise PresignedRequestRejected("not a PUT URL of this store")
        if "x-amz-checksum-sha256" not in query or "content-type" not in query:
            raise PresignedRequestRejected("URL does not sign a content type and checksum")
        if self._clock().timestamp() > int(query["expires"]):
            raise PresignedRequestRejected("expired")
        sent = {k.lower(): v for k, v in headers.items()}
        if sent.get("content-type") != query["content-type"]:
            raise PresignedRequestRejected("Content-Type differs from the signed one")
        if sent.get("x-amz-checksum-sha256") != query["x-amz-checksum-sha256"]:
            raise PresignedRequestRejected("checksum header differs from the signed one")
        if (
            base64.b64encode(hashlib.sha256(data).digest()).decode("ascii")
            != query["x-amz-checksum-sha256"]
        ):
            raise PresignedRequestRejected("body does not match the signed checksum")
        key = parts.path.removeprefix("/")
        self.put(unquote(key), data, hashlib.sha256(data).hexdigest())

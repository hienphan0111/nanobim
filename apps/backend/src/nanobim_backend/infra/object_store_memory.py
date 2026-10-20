"""In-memory ``ObjectStore`` for tests: thread-safe, verifies SHA-256 on put."""

from __future__ import annotations

import hashlib
import threading
from collections.abc import Callable, Iterable
from datetime import UTC, datetime

from nanobim_backend.app.ports import ChecksumMismatch, ObjectInfo, ObjectNotFound


class ObjectExists(Exception):
    """Objects are immutable: a key cannot be rewritten with different bytes."""


class InMemoryObjectStore:
    """Implements ``nanobim_backend.app.ports.ObjectStore``."""

    def __init__(self, clock: Callable[[], datetime] | None = None) -> None:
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

"""``ObjectStore`` over the standard S3 API (RustFS today, cloud S3 later: config only)."""

from __future__ import annotations

import base64
import hashlib
import logging
from collections.abc import Callable, Iterable
from datetime import timedelta
from typing import TYPE_CHECKING, BinaryIO

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from nanobim_backend.app.ports import (
    ChecksumMismatch,
    ObjectInfo,
    ObjectNotFound,
    ObjectStat,
    ObjectTooLarge,
)
from nanobim_backend.infra.config import Settings

if TYPE_CHECKING:
    from mypy_boto3_s3 import S3Client

_NOT_FOUND = {"NoSuchKey", "404", "NotFound"}
_BAD_CHECKSUM = {"BadDigest", "InvalidDigest", "XAmzContentSHA256Mismatch", "InvalidRequest"}
CHUNK_SIZE = 1024 * 1024


def _safe_signing_log(record: logging.LogRecord) -> bool:
    # SEC-10: botocore's debug diagnostics include canonical requests and raw signatures.
    return record.levelno >= logging.WARNING


class S3ObjectStore:
    """Implements ``nanobim_backend.app.ports.ObjectStore`` with path-style addressing."""

    def __init__(
        self, client: S3Client, bucket: str, presign_client: S3Client | None = None
    ) -> None:
        # A persistent logger filter also covers concurrent signers when DEBUG is enabled.
        logging.getLogger("botocore.auth").addFilter(_safe_signing_log)
        self._client = client
        self._bucket = bucket
        # SigV4 signs the Host header: presigned URLs need a client built from the public endpoint.
        self._presign_client = presign_client or client

    @classmethod
    def from_settings(cls, settings: Settings) -> S3ObjectStore:

        def build(endpoint: str) -> S3Client:
            return boto3.client(
                "s3",
                endpoint_url=endpoint,
                region_name=settings.object_store_region,
                aws_access_key_id=settings.object_store_access_key,
                aws_secret_access_key=settings.object_store_secret_key,
                config=Config(
                    signature_version="s3v4",
                    s3={"addressing_style": "path"},
                    request_checksum_calculation="when_required",
                    response_checksum_validation="when_required",
                ),
            )

        public = settings.s3_public_endpoint or settings.object_store_endpoint
        return cls(
            build(settings.object_store_endpoint),
            settings.object_store_bucket,
            build(public),
        )

    @property
    def client(self) -> S3Client:
        return self._client

    def __repr__(self) -> str:
        return f"S3ObjectStore(bucket={self._bucket!r})"

    def put(self, key: str, data: bytes, sha256: str) -> None:
        digest = hashlib.sha256(data).digest()
        try:
            declared = bytes.fromhex(sha256)
        except ValueError:
            raise ChecksumMismatch(key) from None
        if declared != digest:
            raise ChecksumMismatch(key)
        encoded = base64.b64encode(digest).decode("ascii")
        try:
            response = self._client.put_object(
                Bucket=self._bucket, Key=key, Body=data, ChecksumSHA256=encoded
            )
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in _BAD_CHECKSUM:
                raise ChecksumMismatch(key) from exc
            raise
        stored = response.get("ChecksumSHA256")
        if stored is None:
            # Some S3 implementations (moto) omit it from the PUT response; ask the object.
            head = self._client.head_object(Bucket=self._bucket, Key=key, ChecksumMode="ENABLED")
            stored = head.get("ChecksumSHA256")
        # An implementation that never reports a checksum is accepted: the server already
        # validated ``ChecksumSHA256`` on the request, or the local check above would fail.
        if stored is not None and stored != encoded:
            self.delete(key)
            raise ChecksumMismatch(key)

    def get(self, key: str) -> bytes:
        try:
            body = self._client.get_object(Bucket=self._bucket, Key=key)["Body"]
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in _NOT_FOUND:
                raise ObjectNotFound(key) from exc
            raise
        return bytes(body.read())

    def delete(self, key: str) -> None:
        self._client.delete_object(Bucket=self._bucket, Key=key)

    def list(self, prefix: str) -> Iterable[ObjectInfo]:
        infos: list[ObjectInfo] = []
        paginator = self._client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=self._bucket, Prefix=prefix):
            infos.extend(
                ObjectInfo(item["Key"], item["LastModified"], item["Size"])
                for item in page.get("Contents", [])
            )
        return infos

    def presign_put(
        self, key: str, *, content_type: str, sha256_hex: str, expires_in: timedelta
    ) -> str:
        checksum = base64.b64encode(bytes.fromhex(sha256_hex)).decode("ascii")
        return self._presign_client.generate_presigned_url(
            "put_object",
            Params={
                "Bucket": self._bucket,
                "Key": key,
                "ContentType": content_type,
                "ChecksumSHA256": checksum,
            },
            ExpiresIn=int(expires_in.total_seconds()),
            HttpMethod="PUT",
        )

    def presign_get(self, key: str, *, expires_in: timedelta) -> str:
        return self._presign_client.generate_presigned_url(
            "get_object",
            Params={"Bucket": self._bucket, "Key": key},
            ExpiresIn=int(expires_in.total_seconds()),
            HttpMethod="GET",
        )

    def head(self, key: str) -> ObjectStat:
        try:
            response = self._client.head_object(
                Bucket=self._bucket, Key=key, ChecksumMode="ENABLED"
            )
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in _NOT_FOUND:
                raise ObjectNotFound(key) from exc
            raise
        size = response["ContentLength"]
        reported = response.get("ChecksumSHA256")
        # A composite (multipart) checksum is not the object's SHA-256: stream instead.
        if reported is not None and response.get("ChecksumType") != "COMPOSITE":
            try:
                digest = base64.b64decode(reported, validate=True)
            except ValueError:
                digest = b""
            if len(digest) == hashlib.sha256().digest_size:
                return ObjectStat(size, digest.hex())
        hasher = hashlib.sha256()
        streamed = self._stream(key, hasher.update, max_bytes=None)
        return ObjectStat(streamed, hasher.hexdigest())

    def read_into(self, key: str, fileobj: BinaryIO, *, max_bytes: int) -> int:
        return self._stream(key, fileobj.write, max_bytes=max_bytes)

    def read_prefix(self, key: str, length: int) -> bytes:
        if length <= 0:
            return b""
        try:
            body = self._client.get_object(
                Bucket=self._bucket, Key=key, Range=f"bytes=0-{length - 1}"
            )["Body"]
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code")
            if code in _NOT_FOUND:
                raise ObjectNotFound(key) from exc
            if code == "InvalidRange":  # empty object
                return b""
            raise
        try:
            return bytes(body.read(length))
        finally:
            body.close()

    def _stream(self, key: str, sink: Callable[[bytes], object], *, max_bytes: int | None) -> int:
        try:
            body = self._client.get_object(Bucket=self._bucket, Key=key)["Body"]
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in _NOT_FOUND:
                raise ObjectNotFound(key) from exc
            raise
        total = 0
        try:
            for chunk in body.iter_chunks(CHUNK_SIZE):
                if max_bytes is not None and total + len(chunk) > max_bytes:
                    sink(chunk[: max_bytes - total])
                    raise ObjectTooLarge(key)
                sink(chunk)
                total += len(chunk)
        finally:
            body.close()
        return total

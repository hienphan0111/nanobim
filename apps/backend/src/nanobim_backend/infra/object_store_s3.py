"""``ObjectStore`` over the standard S3 API (RustFS today, cloud S3 later: config only)."""

from __future__ import annotations

import base64
import hashlib
from collections.abc import Iterable
from typing import TYPE_CHECKING

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from nanobim_backend.app.ports import ChecksumMismatch, ObjectInfo, ObjectNotFound
from nanobim_backend.infra.config import Settings

if TYPE_CHECKING:
    from mypy_boto3_s3 import S3Client

_NOT_FOUND = {"NoSuchKey", "404", "NotFound"}
_BAD_CHECKSUM = {"BadDigest", "InvalidDigest", "XAmzContentSHA256Mismatch", "InvalidRequest"}


class S3ObjectStore:
    """Implements ``nanobim_backend.app.ports.ObjectStore`` with path-style addressing."""

    def __init__(self, client: S3Client, bucket: str) -> None:
        self._client = client
        self._bucket = bucket

    @classmethod
    def from_settings(cls, settings: Settings) -> S3ObjectStore:
        client = boto3.client(
            "s3",
            endpoint_url=settings.object_store_endpoint,
            region_name=settings.object_store_region,
            aws_access_key_id=settings.object_store_access_key,
            aws_secret_access_key=settings.object_store_secret_key,
            config=Config(
                s3={"addressing_style": "path"},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )
        return cls(client, settings.object_store_bucket)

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

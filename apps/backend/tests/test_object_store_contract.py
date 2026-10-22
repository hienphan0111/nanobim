"""One contract suite run against every ``ObjectStore`` implementation."""

from __future__ import annotations

import base64
import hashlib
import io
import logging
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit

import boto3
import pytest
from botocore.response import StreamingBody
from botocore.stub import Stubber
from moto.server import ThreadedMotoServer

from nanobim_backend.app.ports import (
    ChecksumMismatch,
    ObjectNotFound,
    ObjectStore,
    ObjectTooLarge,
)
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import (
    InMemoryObjectStore,
    PresignedRequestRejected,
)
from nanobim_backend.infra.object_store_s3 import S3ObjectStore

SECRET = "sentinel-secret-key-9f3a"
BUCKET = "nanobim-contract"


@pytest.fixture(scope="module")
def moto_endpoint() -> Iterator[str]:
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=0)
    server.start()
    host, port = server.get_host_and_port()
    endpoint = f"http://{host}:{port}"
    boto3.client(
        "s3",
        endpoint_url=endpoint,
        region_name="us-east-1",
        aws_access_key_id="ak",
        aws_secret_access_key=SECRET,
    ).create_bucket(Bucket=BUCKET)
    try:
        yield endpoint
    finally:
        server.stop()


def _s3(endpoint: str, env: dict[str, str], public: str | None = None) -> S3ObjectStore:
    if public is not None:
        env["NANOBIM_S3_PUBLIC_ENDPOINT"] = public
    env.update(
        NANOBIM_OBJECT_STORE_ENDPOINT=endpoint,
        NANOBIM_OBJECT_STORE_BUCKET=BUCKET,
        NANOBIM_OBJECT_STORE_ACCESS_KEY="ak",
        NANOBIM_OBJECT_STORE_SECRET_KEY=SECRET,
    )
    return S3ObjectStore.from_settings(Settings.from_env(env))


@pytest.fixture(params=["memory", "s3"])
def store(request: pytest.FixtureRequest, env: dict[str, str]) -> ObjectStore:
    if request.param == "memory":
        return InMemoryObjectStore()
    endpoint: str = request.getfixturevalue("moto_endpoint")
    return _s3(endpoint, env)


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def test_put_get_round_trip(store: ObjectStore) -> None:
    data = b"hello \x00 world"
    store.put("rt/a", data, _sha(data))
    assert store.get("rt/a") == data


def test_checksum_mismatch_rejected_and_leaves_no_object(store: ObjectStore) -> None:
    with pytest.raises(ChecksumMismatch):
        store.put("bad/a", b"payload", _sha(b"other"))
    with pytest.raises(ObjectNotFound):
        store.get("bad/a")
    assert list(store.list("bad/")) == []


def test_get_missing_key_raises_object_not_found(store: ObjectStore) -> None:
    with pytest.raises(ObjectNotFound):
        store.get("missing/key")


def test_delete_is_idempotent(store: ObjectStore) -> None:
    store.put("del/a", b"x", _sha(b"x"))
    store.delete("del/a")
    store.delete("del/a")
    with pytest.raises(ObjectNotFound):
        store.get("del/a")


def test_list_returns_all_keys_under_prefix(store: ObjectStore) -> None:
    for i in range(1005):
        store.put(f"many/{i:04d}", b"v", _sha(b"v"))
    store.put("other/x", b"v", _sha(b"v"))
    infos = list(store.list("many/"))
    assert sorted(i.key for i in infos) == [f"many/{i:04d}" for i in range(1005)]
    assert {i.size for i in infos} == {1}


def test_secret_never_in_settings_repr_or_logs(
    env: dict[str, str], moto_endpoint: str, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    store = _s3(moto_endpoint, env)
    store.put("log/a", b"x", _sha(b"x"))
    store.get("log/a")
    settings = Settings.from_env(env)
    assert SECRET not in repr(settings)
    assert SECRET not in str(settings)
    assert SECRET not in repr(store)
    assert SECRET not in caplog.text


# moto neither rejects a wrong ``ChecksumSHA256`` nor reports the stored one, so the server-side
# paths below are driven through a stubbed client (no network).


def _stubbed() -> tuple[S3ObjectStore, Stubber]:
    client = boto3.client(
        "s3", region_name="us-east-1", aws_access_key_id="ak", aws_secret_access_key=SECRET
    )
    return S3ObjectStore(client, BUCKET), Stubber(client)


def test_s3_put_server_rejecting_digest_raises_checksum_mismatch() -> None:
    store, stub = _stubbed()
    stub.add_client_error("put_object", service_error_code="BadDigest", http_status_code=400)
    with stub, pytest.raises(ChecksumMismatch):
        store.put("srv/a", b"x", _sha(b"x"))
    stub.assert_no_pending_responses()


def test_s3_put_stored_checksum_mismatch_deletes_object_and_raises() -> None:
    store, stub = _stubbed()
    wrong = base64.b64encode(hashlib.sha256(b"other").digest()).decode("ascii")
    stub.add_response("put_object", {"ChecksumSHA256": wrong})
    stub.add_response("delete_object", {}, {"Bucket": BUCKET, "Key": "srv/b"})
    with stub, pytest.raises(ChecksumMismatch):
        store.put("srv/b", b"x", _sha(b"x"))
    stub.assert_no_pending_responses()


def test_s3_put_reads_checksum_from_head_when_put_omits_it() -> None:
    store, stub = _stubbed()
    wrong = base64.b64encode(hashlib.sha256(b"other").digest()).decode("ascii")
    stub.add_response("put_object", {})
    stub.add_response("head_object", {"ChecksumSHA256": wrong})
    stub.add_response("delete_object", {}, {"Bucket": BUCKET, "Key": "srv/c"})
    with stub, pytest.raises(ChecksumMismatch):
        store.put("srv/c", b"x", _sha(b"x"))
    stub.assert_no_pending_responses()


def _query(url: str) -> dict[str, str]:
    return {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}


def test_presign_urls_carry_the_requested_expiry(store: ObjectStore) -> None:
    put = store.presign_put(
        "ps/a", content_type="text/plain", sha256_hex=_sha(b"x"), expires_in=timedelta(minutes=15)
    )
    get = store.presign_get("ps/a", expires_in=timedelta(minutes=5))
    assert _query(put)["X-Amz-Expires"] == "900"
    assert _query(get)["X-Amz-Expires"] == "300"


def test_head_returns_size_and_lowercase_sha256(store: ObjectStore) -> None:
    data = b"\x00head me" * 100
    store.put("head/a", data, _sha(data))
    stat = store.head("head/a")
    assert (stat.size_bytes, stat.sha256_hex) == (len(data), _sha(data))


def test_head_missing_key_raises_object_not_found(store: ObjectStore) -> None:
    with pytest.raises(ObjectNotFound):
        store.head("head/missing")


def test_head_streams_in_chunks_when_store_reports_no_checksum(env: dict[str, str]) -> None:
    class Chunks(StreamingBody):
        sizes: list[int]

        def iter_chunks(self, chunk_size: int = 1024) -> Iterator[bytes]:
            self.sizes.append(chunk_size)
            return super().iter_chunks(chunk_size)

    data = b"a" * (2 * 1024 * 1024 + 5)
    body = Chunks(io.BytesIO(data), len(data))
    body.sizes = []
    store, stub = _stubbed()
    stub.add_response("head_object", {"ContentLength": len(data)})
    stub.add_response("get_object", {"Body": body})
    with stub:
        stat = store.head("head/stream")
    assert (stat.size_bytes, stat.sha256_hex) == (len(data), _sha(data))
    assert body.sizes == [1024 * 1024]


def test_head_trusts_reported_checksum_without_reading(env: dict[str, str]) -> None:
    store, stub = _stubbed()
    digest = base64.b64encode(hashlib.sha256(b"x").digest()).decode("ascii")
    stub.add_response("head_object", {"ContentLength": 1, "ChecksumSHA256": digest})
    with stub:
        assert store.head("head/c").sha256_hex == _sha(b"x")
    stub.assert_no_pending_responses()


def test_head_ignores_composite_checksum_and_streams(env: dict[str, str]) -> None:
    store, stub = _stubbed()
    stub.add_response(
        "head_object",
        {"ContentLength": 1, "ChecksumSHA256": "AAAA-2", "ChecksumType": "COMPOSITE"},
    )
    stub.add_response("get_object", {"Body": StreamingBody(io.BytesIO(b"x"), 1)})
    with stub:
        assert store.head("head/m").sha256_hex == _sha(b"x")


def test_read_into_streams_the_whole_object(store: ObjectStore) -> None:
    data = bytes(range(256)) * 9000  # larger than one chunk
    store.put("rd/a", data, _sha(data))
    sink = io.BytesIO()
    assert store.read_into("rd/a", sink, max_bytes=len(data)) == len(data)
    assert sink.getvalue() == data


def test_read_into_over_limit_raises_after_at_most_max_bytes(store: ObjectStore) -> None:
    data = b"z" * 3_000_000
    store.put("rd/big", data, _sha(data))
    sink = io.BytesIO()
    with pytest.raises(ObjectTooLarge):
        store.read_into("rd/big", sink, max_bytes=1_500_000)
    assert len(sink.getvalue()) <= 1_500_000


def test_read_into_missing_key_raises_object_not_found(store: ObjectStore) -> None:
    with pytest.raises(ObjectNotFound):
        store.read_into("rd/missing", io.BytesIO(), max_bytes=10)


def test_read_prefix_returns_first_bytes_or_fewer(store: ObjectStore) -> None:
    store.put("pre/long", b"0123456789", _sha(b"0123456789"))
    store.put("pre/short", b"abc", _sha(b"abc"))
    store.put("pre/empty", b"", _sha(b""))
    assert store.read_prefix("pre/long", 8) == b"01234567"
    assert store.read_prefix("pre/short", 8) == b"abc"
    assert store.read_prefix("pre/empty", 8) == b""
    with pytest.raises(ObjectNotFound):
        store.read_prefix("pre/missing", 8)


def test_s3_presigned_put_signs_content_type_and_checksum(
    env: dict[str, str], moto_endpoint: str
) -> None:
    import requests

    store = _s3(moto_endpoint, env)
    data = b"uploaded by the desktop"
    url = store.presign_put(
        "up/a",
        content_type="application/pdf",
        sha256_hex=_sha(data),
        expires_in=timedelta(seconds=900),
    )
    signed = _query(url)["X-Amz-SignedHeaders"].split(";")
    assert "content-type" in signed
    assert "x-amz-checksum-sha256" in signed
    checksum = base64.b64encode(hashlib.sha256(data).digest()).decode("ascii")
    headers = {"Content-Type": "application/pdf", "x-amz-checksum-sha256": checksum}
    assert requests.put(url, data=data, headers=headers, timeout=10).status_code == 200
    assert store.head("up/a").sha256_hex == _sha(data)
    assert store.get("up/a") == data


def test_s3_presigned_urls_use_the_public_endpoint(env: dict[str, str], moto_endpoint: str) -> None:
    store = _s3(moto_endpoint, env, public="http://localhost:9000")
    put = store.presign_put(
        "pub/a", content_type="text/plain", sha256_hex=_sha(b"x"), expires_in=timedelta(minutes=1)
    )
    get = store.presign_get("pub/a", expires_in=timedelta(minutes=1))
    assert put.startswith("http://localhost:9000/")
    assert get.startswith("http://localhost:9000/")


def test_s3_presigned_urls_fall_back_to_the_internal_endpoint(
    env: dict[str, str], moto_endpoint: str
) -> None:
    store = _s3(moto_endpoint, env)
    assert store.presign_get("pub/a", expires_in=timedelta(minutes=1)).startswith(
        moto_endpoint + "/"
    )


def test_s3_repr_and_presigned_urls_hide_credentials(
    env: dict[str, str], moto_endpoint: str
) -> None:
    store = _s3(moto_endpoint, env, public="http://localhost:9000")
    url = store.presign_get("k", expires_in=timedelta(minutes=1))
    assert SECRET not in url
    assert SECRET not in repr(store)
    assert url not in repr(store)


def test_memory_simulated_put_enforces_signed_content_type_and_checksum() -> None:
    memory = InMemoryObjectStore(bucket="b")
    data = b"payload"
    checksum = base64.b64encode(hashlib.sha256(data).digest()).decode("ascii")
    good = {"Content-Type": "image/png", "x-amz-checksum-sha256": checksum}
    url = memory.presign_put(
        "m/a", content_type="image/png", sha256_hex=_sha(data), expires_in=timedelta(minutes=15)
    )
    assert url.startswith("memory://b/m/a?method=PUT&expires=")
    with pytest.raises(PresignedRequestRejected):
        memory.simulate_presigned_put(url, b"other bytes", good)
    with pytest.raises(PresignedRequestRejected):
        memory.simulate_presigned_put(url, data, {**good, "Content-Type": "text/plain"})
    with pytest.raises(PresignedRequestRejected):
        memory.simulate_presigned_put(url, data, {"Content-Type": "image/png"})
    with pytest.raises(ObjectNotFound):
        memory.get("m/a")
    memory.simulate_presigned_put(url, data, good)
    assert memory.get("m/a") == data


def test_memory_simulated_put_rejects_expired_url() -> None:
    now = [datetime(2026, 1, 1, tzinfo=UTC)]
    memory = InMemoryObjectStore(clock=lambda: now[0])
    checksum = base64.b64encode(hashlib.sha256(b"x").digest()).decode("ascii")
    url = memory.presign_put(
        "m/e", content_type="a/b", sha256_hex=_sha(b"x"), expires_in=timedelta(seconds=10)
    )
    now[0] += timedelta(seconds=11)
    with pytest.raises(PresignedRequestRejected):
        memory.simulate_presigned_put(
            url, b"x", {"Content-Type": "a/b", "x-amz-checksum-sha256": checksum}
        )

"""One contract suite run against every ``ObjectStore`` implementation."""

from __future__ import annotations

import base64
import hashlib
import logging
from collections.abc import Iterator

import boto3
import pytest
from botocore.stub import Stubber
from moto.server import ThreadedMotoServer

from nanobim_backend.app.ports import ChecksumMismatch, ObjectNotFound, ObjectStore
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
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


def _s3(endpoint: str, env: dict[str, str]) -> S3ObjectStore:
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

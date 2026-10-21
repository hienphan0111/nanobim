import asyncio
import json
import logging
import shutil
import uuid
from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel

from nanobim_backend.api.errors import CORRELATION_HEADER
from nanobim_backend.api.main import create_app
from nanobim_backend.app.contracts import default_contracts_dir, get_registry
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import (
    FIELD_CODES,
    HTTP_ERROR,
    INTERNAL_ERROR,
    MESSAGES,
    VALIDATION_FAILED,
    message_for,
)
from nanobim_backend.infra.config import Settings
from tests.contract_harness import assert_route_matches_contract

SECRET = "super-secret-detail"
CLIENT_CORRELATION_ID = "12345678-abcd-4abc-8abc-123456789abc"


class Payload(BaseModel):
    name: str


def build(settings: Settings) -> FastAPI:
    app = create_app(settings)

    @app.get("/conflict")
    def conflict() -> None:
        raise AppError(
            409,
            "REVISION_CONFLICT",
            f"Revision conflict {SECRET}",
            False,
            field_errors=(FieldError("/rev", "STALE", f"stale {SECRET}"),),
            details={"expected": 2},
        )

    @app.get("/boom")
    def boom() -> None:
        raise RuntimeError(SECRET)

    @app.get("/only-get")
    def only_get() -> None:
        return None

    @app.post("/echo")
    def echo(payload: Payload) -> dict[str, str]:
        return {"name": payload.name}

    @app.get("/count")
    def count(limit: int) -> dict[str, int]:
        return {"limit": limit}

    @app.get("/projects/{projectId}/jobs/{jobId}")
    def get_job(projectId: str, jobId: str) -> dict[str, Any]:
        return {
            "jobId": jobId,
            "state": "QUEUED",
            "progress": 0,
            "correlationId": str(uuid.uuid4()),
        }

    return app


def assert_envelope(resp: httpx.Response, status: int) -> dict[str, Any]:
    assert resp.status_code == status
    body: dict[str, Any] = resp.json()
    assert get_registry().validate("error", body) == []
    assert resp.headers[CORRELATION_HEADER] == body["correlationId"]
    return body


def test_app_error_409(settings: Settings) -> None:
    resp = TestClient(build(settings)).get("/conflict")
    body = assert_envelope(resp, 409)
    assert body["code"] == "REVISION_CONFLICT"
    assert body["fieldErrors"][0]["path"] == "/rev"
    assert body["details"] == {"expected": 2}
    assert SECRET not in resp.text


def test_uncataloged_app_error_text_never_reaches_the_wire(settings: Settings) -> None:
    body = assert_envelope(TestClient(build(settings)).get("/conflict"), 409)
    assert body["message"] == MESSAGES["HTTP_ERROR"]
    assert body["fieldErrors"][0]["message"] == MESSAGES["HTTP_ERROR"]


def test_request_validation_400(settings: Settings) -> None:
    resp = TestClient(build(settings)).post("/echo", json={"name": 5})
    body = assert_envelope(resp, 400)
    assert body["code"] == "VALIDATION_FAILED"
    assert body["fieldErrors"][0]["path"] == "/name"


def test_unhandled_500_is_generic(settings: Settings) -> None:
    # Default raise_server_exceptions=True: the exception must not escape the app to the server.
    client = TestClient(build(settings))
    resp = client.get("/boom")
    assert_envelope(resp, 500)
    assert SECRET not in resp.text
    assert "Traceback" not in resp.text


def test_unknown_route_uses_envelope(settings: Settings) -> None:
    assert_envelope(TestClient(build(settings)).get("/missing"), 404)


def test_valid_client_correlation_id_is_kept(settings: Settings) -> None:
    client_id = CLIENT_CORRELATION_ID
    client = TestClient(build(settings))
    for path, status in (("/missing", 404), ("/boom", 500)):
        resp = client.get(path, headers={CORRELATION_HEADER: client_id})
        assert assert_envelope(resp, status)["correlationId"] == client_id
        assert resp.headers[CORRELATION_HEADER] == client_id


def test_500_log_uses_kept_client_id(settings: Settings, caplog: pytest.LogCaptureFixture) -> None:
    client_id = CLIENT_CORRELATION_ID
    with caplog.at_level(logging.ERROR):
        resp = TestClient(build(settings)).get("/boom", headers={CORRELATION_HEADER: client_id})
    assert f"correlationId={resp.headers[CORRELATION_HEADER]} " in caplog.text
    assert client_id in caplog.text


@pytest.mark.parametrize(
    "bad",
    [
        "abc",
        "g" * 36,
        CLIENT_CORRELATION_ID.upper(),
        "{" + CLIENT_CORRELATION_ID + "}",
        "urn:uuid:" + CLIENT_CORRELATION_ID,
        CLIENT_CORRELATION_ID.replace("-", ""),
        "",
        "a" * 10_240,
    ],
)
def test_invalid_client_correlation_id_is_replaced(settings: Settings, bad: str) -> None:
    resp = TestClient(build(settings)).get("/conflict", headers={CORRELATION_HEADER: bad})
    new = assert_envelope(resp, 409)["correlationId"]
    assert new != bad
    assert str(uuid.UUID(new)) == new


def test_duplicated_client_correlation_id_is_replaced(settings: Settings) -> None:
    ids = [CLIENT_CORRELATION_ID, "87654321-dcba-4cba-8cba-cba987654321"]
    resp = TestClient(build(settings)).get(
        "/conflict", headers=[(CORRELATION_HEADER, i) for i in ids]
    )
    assert assert_envelope(resp, 409)["correlationId"] not in ids


def test_requests_without_header_get_distinct_ids(settings: Settings) -> None:
    client = TestClient(build(settings))
    ids = {assert_envelope(client.get("/conflict"), 409)["correlationId"] for _ in range(2)}
    assert len(ids) == 2


def test_concurrent_requests_get_distinct_ids(settings: Settings) -> None:
    app = build(settings)

    async def run() -> list[httpx.Response]:
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
            return list(await asyncio.gather(client.get("/conflict"), client.get("/conflict")))

    first, second = asyncio.run(run())
    ids = {assert_envelope(r, 409)["correlationId"] for r in (first, second)}
    assert len(ids) == 2


def test_contract_harness(settings: Settings) -> None:
    app = build(settings)
    job_id = str(uuid.uuid4())
    resp = TestClient(app).get(f"/projects/{uuid.uuid4()}/jobs/{job_id}")
    assert_route_matches_contract(app, "getJob", resp)


def test_500_logs_contain_no_exception_content(
    settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    # Nothing re-raised to the server means Uvicorn has no exception to log.
    client = TestClient(build(settings))
    resp = client.get("/boom")
    assert resp.status_code == 500
    assert body_clean(resp.text)
    for record in caplog.records:
        rendered = record.getMessage() + str(record.exc_info) + str(record.exc_text)
        assert SECRET not in rendered
        assert "Traceback" not in rendered
        assert record.exc_info is None
    assert any(r.name == "nanobim_backend.api.errors" for r in caplog.records)


def body_clean(text: str) -> bool:
    return SECRET not in text and "Traceback" not in text


def test_messages_come_from_catalog(settings: Settings) -> None:
    client = TestClient(build(settings))
    body = assert_envelope(client.post("/echo", json={"name": 5}), 400)
    assert body["message"] == MESSAGES["VALIDATION_FAILED"]
    assert [fe["code"] for fe in body["fieldErrors"]] == ["type"]
    for fe in body["fieldErrors"]:
        assert fe["message"] == message_for(fe["code"])
    missing = assert_envelope(client.post("/echo", json={}), 400)
    assert missing["fieldErrors"][0]["code"] == "required"
    assert missing["fieldErrors"][0]["message"] == MESSAGES["required"]
    boom = client.get("/boom")
    assert boom.json()["message"] == MESSAGES["INTERNAL_ERROR"]


def test_catalog_covers_every_emitted_code() -> None:
    from nanobim_backend.api import errors
    from nanobim_backend.app import contracts

    emitted = {
        VALIDATION_FAILED,
        INTERNAL_ERROR,
        HTTP_ERROR,
        *errors._HTTP_CODES.values(),
        *FIELD_CODES,
        *errors._PYDANTIC_FIELD_CODES.values(),
        *contracts._FIELD_CODES.values(),
    }
    assert emitted <= set(MESSAGES)


def test_unparseable_number_is_a_type_error(settings: Settings) -> None:
    body = assert_envelope(TestClient(build(settings)).get("/count?limit=abc"), 400)
    assert body["fieldErrors"] == [
        {"path": "/query/limit", "code": "type", "message": MESSAGES["type"]}
    ]


def test_405_keeps_allow_header(settings: Settings) -> None:
    resp = TestClient(build(settings)).post("/only-get", headers={CORRELATION_HEADER: "evil"})
    body = assert_envelope(resp, 405)
    assert "GET" in resp.headers["Allow"]
    assert resp.headers[CORRELATION_HEADER] == body["correlationId"]


def test_alternate_contracts_dir(tmp_path: Path, settings: Settings) -> None:
    alt = tmp_path / "contracts"
    shutil.copytree(default_contracts_dir(), alt)
    schema_path = alt / "schemas" / "job.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    schema["required"] = [*schema["required"], "marker"]
    schema_path.write_text(json.dumps(schema), encoding="utf-8")

    app = build(replace(settings, contracts_dir=str(alt)))
    assert any(
        e.path == "" and e.code == "required"
        for e in app.state.contracts.validate(
            "job",
            {
                "jobId": str(uuid.uuid4()),
                "state": "QUEUED",
                "progress": 0,
                "correlationId": str(uuid.uuid4()),
            },
        )
    )
    resp = TestClient(app).get(f"/projects/{uuid.uuid4()}/jobs/{uuid.uuid4()}")
    assert_route_matches_contract(build(settings), "getJob", resp)
    with pytest.raises(AssertionError):
        assert_route_matches_contract(app, "getJob", resp)
    with pytest.raises(AssertionError):
        assert_route_matches_contract(build(settings), "getJob", resp, contracts_dir=alt)

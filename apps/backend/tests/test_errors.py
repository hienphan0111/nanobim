import asyncio
import uuid
from typing import Any

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel

from contract_harness import assert_route_matches_contract
from nanobim_backend.api.contracts import get_registry
from nanobim_backend.api.errors import CORRELATION_HEADER
from nanobim_backend.api.main import create_app
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.infra.config import Settings

SECRET = "super-secret-detail"


class Payload(BaseModel):
    name: str


def build(settings: Settings) -> FastAPI:
    app = create_app(settings)

    @app.get("/conflict")
    def conflict() -> None:
        raise AppError(
            409,
            "REVISION_CONFLICT",
            "Revision conflict",
            False,
            field_errors=(FieldError("/rev", "STALE", "stale"),),
            details={"expected": 2},
        )

    @app.get("/boom")
    def boom() -> None:
        raise RuntimeError(SECRET)

    @app.post("/echo")
    def echo(payload: Payload) -> dict[str, str]:
        return {"name": payload.name}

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
    body = assert_envelope(TestClient(build(settings)).get("/conflict"), 409)
    assert body["code"] == "REVISION_CONFLICT"
    assert body["fieldErrors"][0]["path"] == "/rev"
    assert body["details"] == {"expected": 2}


def test_request_validation_400(settings: Settings) -> None:
    resp = TestClient(build(settings)).post("/echo", json={"name": 5})
    body = assert_envelope(resp, 400)
    assert body["code"] == "VALIDATION_FAILED"
    assert body["fieldErrors"][0]["path"] == "/name"


def test_unhandled_500_is_generic(settings: Settings) -> None:
    client = TestClient(build(settings), raise_server_exceptions=False)
    resp = client.get("/boom")
    assert_envelope(resp, 500)
    assert SECRET not in resp.text
    assert "Traceback" not in resp.text


def test_unknown_route_uses_envelope(settings: Settings) -> None:
    assert_envelope(TestClient(build(settings)).get("/missing"), 404)


def test_client_correlation_id_ignored(settings: Settings) -> None:
    client_id = str(uuid.uuid4())
    resp = TestClient(build(settings)).get("/conflict", headers={CORRELATION_HEADER: client_id})
    assert assert_envelope(resp, 409)["correlationId"] != client_id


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

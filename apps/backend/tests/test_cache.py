from collections.abc import Iterator

import pytest
from fastapi import APIRouter, FastAPI
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.testclient import TestClient
from pydantic import BaseModel

from nanobim_backend.api.cache import no_store_headers
from nanobim_backend.api.main import create_app
from nanobim_backend.app.errors import AppError
from nanobim_backend.infra.config import Settings


class Payload(BaseModel):
    name: str


def build(settings: Settings) -> FastAPI:
    app = create_app(settings)
    router = APIRouter()

    @router.get("/plain")
    def plain() -> dict[str, int]:
        return {"a": 1}

    @router.get("/vary")
    def vary() -> JSONResponse:
        return JSONResponse({}, headers={"Vary": "Accept"})

    @router.get("/vary-multiple")
    def vary_multiple() -> JSONResponse:
        response = JSONResponse({}, headers={"Vary": "Accept"})
        response.headers.append("Vary", "Accept-Language")
        return response

    @router.get("/vary-existing")
    def vary_existing(value: str) -> JSONResponse:
        response = JSONResponse({}, headers={"Vary": "Accept"})
        response.headers.append("Vary", value)
        return response

    @router.get("/secret")
    def secret() -> JSONResponse:
        return JSONResponse({}, headers=no_store_headers())

    @router.get("/weaker")
    def weaker() -> JSONResponse:
        return JSONResponse({}, headers={"Cache-Control": "max-age=60", "Vary": "Accept"})

    @router.get("/err-weak")
    def err_weak() -> JSONResponse:
        return JSONResponse({}, status_code=403, headers={"Cache-Control": "max-age=60"})

    @router.get("/conflict")
    def conflict() -> None:
        raise AppError(409, "REVISION_CONFLICT", "x", False)

    @router.get("/invalid")
    def invalid() -> None:
        raise AppError(422, "VALIDATION_FAILED", "x", False)

    @router.get("/boom")
    def boom() -> None:
        raise RuntimeError("boom")

    @router.post("/echo")
    def echo(payload: Payload) -> Payload:
        return payload

    @router.get("/stream")
    def stream() -> StreamingResponse:
        def chunks() -> Iterator[bytes]:
            yield b"one,"
            yield b"two"

        return StreamingResponse(chunks())

    app.include_router(router)
    return app


def client(settings: Settings) -> TestClient:
    return TestClient(build(settings), raise_server_exceptions=False)


def test_default_private_no_cache_and_vary(settings: Settings) -> None:
    resp = client(settings).get("/plain")
    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "private, no-cache"
    assert resp.headers["vary"] == "Authorization"


def test_vary_is_merged(settings: Settings) -> None:
    assert client(settings).get("/vary").headers["vary"] == "Accept, Authorization"


def test_all_vary_fields_are_preserved(settings: Settings) -> None:
    resp = client(settings).get("/vary-multiple")
    assert resp.headers["vary"] == "Accept, Accept-Language, Authorization"


@pytest.mark.parametrize("value", ["authorization", "*"])
def test_existing_authorization_or_wildcard_is_preserved(settings: Settings, value: str) -> None:
    resp = client(settings).get("/vary-existing", params={"value": value})
    assert resp.headers.get_list("vary") == ["Accept", value]


def test_no_store_helper_is_kept_exactly(settings: Settings) -> None:
    resp = client(settings).get("/secret")
    assert resp.headers["cache-control"] == "no-store"
    assert resp.headers["pragma"] == "no-cache"
    assert "vary" not in resp.headers


def test_route_may_set_weaker_policy(settings: Settings) -> None:
    resp = client(settings).get("/weaker")
    assert resp.headers["cache-control"] == "max-age=60"
    assert resp.headers["vary"] == "Accept"


def test_errors_are_always_no_store(settings: Settings) -> None:
    c = client(settings)
    assert c.get("/missing").status_code == 404
    assert c.get("/missing").headers["cache-control"] == "no-store"
    resp = c.post("/echo", json={"name": 5})
    assert resp.status_code in (400, 422)
    assert resp.headers["cache-control"] == "no-store"
    resp = c.get("/conflict")
    assert resp.status_code == 409
    assert resp.headers["cache-control"] == "no-store"
    resp = c.get("/invalid")
    assert resp.status_code == 422
    assert resp.headers["cache-control"] == "no-store"
    resp = c.get("/boom")
    assert resp.status_code == 500
    assert resp.headers["cache-control"] == "no-store"
    resp = c.get("/err-weak")
    assert resp.status_code == 403
    assert resp.headers["cache-control"] == "no-store"


def test_streaming_response_headers_once_body_unchanged(settings: Settings) -> None:
    resp = client(settings).get("/stream")
    assert resp.content == b"one,two"
    assert resp.headers.get_list("cache-control") == ["private, no-cache"]
    assert resp.headers.get_list("vary") == ["Authorization"]

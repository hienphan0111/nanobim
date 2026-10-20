import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from nanobim_backend.api.errors import install_error_handling
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor

SECRET = "s" * 40
BINDING = CursorBinding("listMembers", "t", "c", "p", "f", None)


PAGE = Depends(page_params)


@pytest.fixture
def client() -> TestClient:
    app = FastAPI()
    install_error_handling(app)

    @app.get("/items")
    def items(params: PageParams = PAGE) -> dict[str, object]:
        position = decode_page_cursor(SECRET, params, BINDING)
        return {"limit": params.limit, "position": position}

    return TestClient(app)


def test_defaults(client: TestClient) -> None:
    assert client.get("/items").json() == {"limit": 50, "position": None}


def test_limit_bounds_accepted(client: TestClient) -> None:
    assert client.get("/items?limit=1").json()["limit"] == 1
    assert client.get("/items?limit=100").json()["limit"] == 100


@pytest.mark.parametrize("limit", ["0", "101", "abc", "-1", "1.5", ""])
def test_bad_limit(client: TestClient, limit: str) -> None:
    r = client.get("/items", params={"limit": limit})
    assert r.status_code == 400
    body = r.json()
    assert body["code"] == "VALIDATION_FAILED"
    assert [e["path"] for e in body["fieldErrors"]] == ["/query/limit"]


def test_valid_cursor(client: TestClient) -> None:
    token = encode_cursor(SECRET, BINDING, ("a", "b"))
    assert client.get("/items", params={"cursor": token}).json()["position"] == ["a", "b"]


@pytest.mark.parametrize("cursor", ["garbage", "", "x" * 10_240])
def test_bad_cursor(client: TestClient, cursor: str) -> None:
    r = client.get("/items", params={"cursor": cursor})
    assert r.status_code == 422
    assert r.json()["code"] == "CURSOR_INVALID"

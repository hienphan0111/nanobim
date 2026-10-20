from fastapi.testclient import TestClient

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings


def test_generated_docs_are_disabled(settings: Settings) -> None:
    client = TestClient(create_app(settings))
    assert client.get("/docs").status_code == 404
    assert client.get("/openapi.json").status_code == 404

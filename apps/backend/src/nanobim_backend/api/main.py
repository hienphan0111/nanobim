"""FastAPI application factory (HTTP boundary only)."""

from fastapi import FastAPI

from nanobim_backend.api.cache import CachePolicyMiddleware
from nanobim_backend.api.contracts import get_registry
from nanobim_backend.api.errors import install_error_handling
from nanobim_backend.infra.config import Settings


def create_app(settings: Settings) -> FastAPI:
    app = FastAPI(title="NanoBIM", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = settings
    app.state.contracts = get_registry(settings.contracts_dir)
    install_error_handling(app)
    # Added last so it is outermost and also covers the 500 rendered by CorrelationIdMiddleware.
    app.add_middleware(CachePolicyMiddleware)
    return app


def create_app_from_env() -> FastAPI:
    """Uvicorn factory entry point: ``uvicorn --factory ...:create_app_from_env``."""
    return create_app(Settings.from_env())

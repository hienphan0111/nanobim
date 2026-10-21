"""FastAPI application factory (HTTP boundary only)."""

from fastapi import FastAPI

from nanobim_backend.api.cache import CachePolicyMiddleware
from nanobim_backend.api.errors import install_error_handling
from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.ports import SigningKeySource
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.jwks import HttpJwksKeySource


def create_app(settings: Settings, signing_keys: SigningKeySource | None = None) -> FastAPI:
    app = FastAPI(title="NanoBIM", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = settings
    app.state.signing_keys = signing_keys or HttpJwksKeySource(
        settings.oidc_issuer, settings.oidc_discovery_url
    )
    app.state.contracts = get_registry(settings.contracts_dir)
    install_error_handling(app)
    # Added last so it is outermost and also covers the 500 rendered by CorrelationIdMiddleware.
    app.add_middleware(CachePolicyMiddleware)
    return app


def create_app_from_env() -> FastAPI:
    """Uvicorn factory entry point: ``uvicorn --factory ...:create_app_from_env``."""
    return create_app(Settings.from_env())

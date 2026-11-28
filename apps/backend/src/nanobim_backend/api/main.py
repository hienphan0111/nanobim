"""FastAPI application factory (HTTP boundary only)."""

from collections.abc import Callable
from functools import partial

from fastapi import FastAPI

from nanobim_backend.api.cache import CachePolicyMiddleware
from nanobim_backend.api.errors import install_error_handling
from nanobim_backend.api.routes.audit import router as audit_router
from nanobim_backend.api.routes.basis import router as basis_router
from nanobim_backend.api.routes.checks import router as checks_router
from nanobim_backend.api.routes.devices import router as devices_router
from nanobim_backend.api.routes.documents import router as documents_router
from nanobim_backend.api.routes.events import router as events_router
from nanobim_backend.api.routes.families import router as families_router
from nanobim_backend.api.routes.issues import router as issues_router
from nanobim_backend.api.routes.jobs import router as jobs_router
from nanobim_backend.api.routes.me import router as me_router
from nanobim_backend.api.routes.members import router as members_router
from nanobim_backend.api.routes.model_snapshots import router as model_snapshots_router
from nanobim_backend.api.routes.models import router as models_router
from nanobim_backend.api.routes.project_config import router as project_config_router
from nanobim_backend.api.routes.projects import router as projects_router
from nanobim_backend.api.routes.provider_credentials import router as provider_credentials_router
from nanobim_backend.api.routes.references import router as references_router
from nanobim_backend.api.routes.rulesets import router as rulesets_router
from nanobim_backend.api.routes.settings import router as settings_router
from nanobim_backend.api.routes.sources import router as sources_router
from nanobim_backend.api.routes.uploads import router as uploads_router
from nanobim_backend.api.routes.viewpoints import router as viewpoints_router
from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.entitlements import LicenseSigner
from nanobim_backend.app.ports import ObjectStore, ProviderProbe, SigningKeySource, UnitOfWork
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.credential_cipher import AesGcmCredentialCipher
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.jwks import HttpJwksKeySource
from nanobim_backend.infra.license_signer import load_license_signer
from nanobim_backend.infra.object_store_s3 import S3ObjectStore
from nanobim_backend.infra.provider_probe import HttpxProviderProbe
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork


def create_app(
    settings: Settings,
    signing_keys: SigningKeySource | None = None,
    uow_factory: Callable[[], UnitOfWork] | None = None,
    license_signer: LicenseSigner | None = None,
    object_store: ObjectStore | None = None,
    provider_probe: ProviderProbe | None = None,
) -> FastAPI:
    app = FastAPI(title="NanoBIM", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = settings
    app.state.license_signer = license_signer
    app.state.object_store = object_store
    app.state.provider_probe = provider_probe or HttpxProviderProbe()
    app.state.credential_cipher = (
        AesGcmCredentialCipher(settings.credential_kek, settings.credential_kek_id)
        if settings.credential_kek is not None
        else None
    )
    app.state.signing_keys = signing_keys or HttpJwksKeySource(
        settings.oidc_issuer, settings.oidc_discovery_url
    )
    if uow_factory is None:
        engine = make_engine(settings.database_url)  # connects lazily
        uow_factory = partial(SqlUnitOfWork, engine, app.state.credential_cipher)
    app.state.uow_factory = uow_factory
    app.state.contracts = get_registry(settings.contracts_dir)
    install_error_handling(app)
    app.include_router(jobs_router)
    app.include_router(events_router)
    app.include_router(audit_router)
    app.include_router(members_router)
    app.include_router(me_router)
    app.include_router(projects_router)
    app.include_router(families_router)
    app.include_router(rulesets_router)
    app.include_router(project_config_router)
    app.include_router(basis_router)
    app.include_router(issues_router)
    app.include_router(viewpoints_router)
    app.include_router(model_snapshots_router)
    app.include_router(settings_router)
    app.include_router(checks_router)
    app.include_router(uploads_router)
    app.include_router(sources_router)
    app.include_router(documents_router)
    app.include_router(references_router)
    app.include_router(devices_router)
    app.include_router(models_router)
    app.include_router(provider_credentials_router)
    # Added last so it is outermost and also covers the 500 rendered by CorrelationIdMiddleware.
    app.add_middleware(CachePolicyMiddleware)
    return app


def create_app_from_env() -> FastAPI:
    """Uvicorn factory entry point: ``uvicorn --factory ...:create_app_from_env``."""
    settings = Settings.from_env()
    return create_app(
        settings,
        license_signer=load_license_signer(settings.license_signing_key_file),
        object_store=S3ObjectStore.from_settings(settings),
    )

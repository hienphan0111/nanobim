import pytest

from nanobim_backend.infra.config import Settings

ENV = {
    "NANOBIM_DATABASE_URL": "postgresql+psycopg://user:s3cretpw@db:5432/nano",
    "NANOBIM_OBJECT_STORE_ENDPOINT": "http://rustfs:9000",
    "NANOBIM_OBJECT_STORE_BUCKET": "nanobim",
    "NANOBIM_OIDC_ISSUER": "https://idp.example",
    "NANOBIM_OIDC_AUDIENCE": "nanobim-api",
}


@pytest.fixture
def env() -> dict[str, str]:
    return dict(ENV)


@pytest.fixture
def settings(env: dict[str, str]) -> Settings:
    return Settings.from_env(env)

import pytest

from nanobim_backend.infra.config import ConfigError, Settings


def test_loads_values(settings: Settings) -> None:
    assert settings.object_store_bucket == "nanobim"
    assert settings.oidc_audience == "nanobim-api"


def test_missing_database_url_names_variable(env: dict[str, str]) -> None:
    del env["NANOBIM_DATABASE_URL"]
    with pytest.raises(ConfigError, match="NANOBIM_DATABASE_URL") as info:
        Settings.from_env(env)
    assert info.value.variables == ("NANOBIM_DATABASE_URL",)


def test_secret_not_in_repr_or_str(settings: Settings) -> None:
    assert "s3cretpw" not in repr(settings)
    assert "s3cretpw" not in str(settings)

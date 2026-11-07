import base64

import pytest

from nanobim_backend.domain.uploads import DEFAULT_UPLOAD_MAX_BYTES, PURPOSES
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


def test_idempotency_settings_default_to_seven_days_and_ten_seconds(settings: Settings) -> None:
    assert (settings.idempotency_retention_days, settings.lock_timeout_seconds) == (7, 10.0)


def test_idempotency_settings_read_from_env(env: dict[str, str]) -> None:
    env["NANOBIM_IDEMPOTENCY_RETENTION_DAYS"] = "30"
    env["NANOBIM_LOCK_TIMEOUT_SECONDS"] = "2.5"
    loaded = Settings.from_env(env)
    assert (loaded.idempotency_retention_days, loaded.lock_timeout_seconds) == (30, 2.5)


def test_retention_of_seven_days_is_accepted(env: dict[str, str]) -> None:
    env["NANOBIM_IDEMPOTENCY_RETENTION_DAYS"] = "7"
    loaded = Settings.from_env(env)
    assert loaded.idempotency_retention_days == 7
    assert (loaded.idempotency_purge_interval_seconds, loaded.idempotency_purge_limit) == (
        300.0,
        500,
    )


@pytest.mark.parametrize(
    ("variable", "value"),
    [
        ("NANOBIM_IDEMPOTENCY_RETENTION_DAYS", "seven"),
        ("NANOBIM_IDEMPOTENCY_RETENTION_DAYS", "0"),
        ("NANOBIM_IDEMPOTENCY_RETENTION_DAYS", "6"),
        ("NANOBIM_IDEMPOTENCY_PURGE_INTERVAL_SECONDS", "0"),
        ("NANOBIM_IDEMPOTENCY_PURGE_LIMIT", "0"),
        ("NANOBIM_LOCK_TIMEOUT_SECONDS", "-1"),
        ("NANOBIM_LOCK_TIMEOUT_SECONDS", "0"),
        ("NANOBIM_LOCK_TIMEOUT_SECONDS", "nan"),
        ("NANOBIM_LOCK_TIMEOUT_SECONDS", "inf"),
    ],
)
def test_invalid_idempotency_setting_names_variable(
    env: dict[str, str], variable: str, value: str
) -> None:
    env[variable] = value
    with pytest.raises(ConfigError) as info:
        Settings.from_env(env)
    assert info.value.variables == (variable,)


def test_object_store_credentials_and_region_default_to_unset_and_us_east_1(
    settings: Settings,
) -> None:
    assert settings.object_store_access_key is None
    assert settings.object_store_secret_key is None
    assert settings.object_store_region == "us-east-1"


def test_object_store_region_read_from_env(env: dict[str, str]) -> None:
    env["NANOBIM_OBJECT_STORE_REGION"] = "ap-southeast-1"
    assert Settings.from_env(env).object_store_region == "ap-southeast-1"


@pytest.mark.parametrize(
    "variable", ["NANOBIM_OBJECT_STORE_ACCESS_KEY", "NANOBIM_OBJECT_STORE_SECRET_KEY"]
)
def test_object_store_credentials_must_be_set_together(env: dict[str, str], variable: str) -> None:
    env[variable] = "only-one"
    with pytest.raises(ConfigError) as info:
        Settings.from_env(env)
    assert info.value.variables == (
        "NANOBIM_OBJECT_STORE_ACCESS_KEY",
        "NANOBIM_OBJECT_STORE_SECRET_KEY",
    )


def test_cursor_secret_required(env: dict[str, str]) -> None:
    del env["NANOBIM_CURSOR_SECRET"]
    with pytest.raises(ConfigError) as info:
        Settings.from_env(env)
    assert info.value.variables == ("NANOBIM_CURSOR_SECRET",)


def test_cursor_secret_too_short(env: dict[str, str]) -> None:
    env["NANOBIM_CURSOR_SECRET"] = "x" * 31
    with pytest.raises(ConfigError):
        Settings.from_env(env)


def test_cursor_secret_not_in_repr(env: dict[str, str]) -> None:
    assert env["NANOBIM_CURSOR_SECRET"] not in repr(Settings.from_env(env))


def test_s3_public_endpoint_defaults_to_unset(settings: Settings) -> None:
    assert settings.s3_public_endpoint is None


def test_s3_public_endpoint_read_from_env(env: dict[str, str]) -> None:
    env["NANOBIM_S3_PUBLIC_ENDPOINT"] = "http://localhost:9000"
    assert Settings.from_env(env).s3_public_endpoint == "http://localhost:9000"


def test_s3_public_endpoint_empty_means_unset(env: dict[str, str]) -> None:
    env["NANOBIM_S3_PUBLIC_ENDPOINT"] = "  "
    assert Settings.from_env(env).s3_public_endpoint is None


@pytest.mark.parametrize(
    "value", ["localhost:9000", "ftp://host/", "http://", "/path", "http://h:port", "not a url"]
)
def test_s3_public_endpoint_must_be_absolute_http_url(env: dict[str, str], value: str) -> None:
    env["NANOBIM_S3_PUBLIC_ENDPOINT"] = value
    with pytest.raises(ConfigError) as info:
        Settings.from_env(env)
    assert info.value.variables == ("NANOBIM_S3_PUBLIC_ENDPOINT",)


def test_pdf_max_pages_defaults_to_5000_and_reads_env(env: dict[str, str]) -> None:
    assert Settings.from_env(env).pdf_max_pages == 5000
    assert Settings.from_env({**env, "NANOBIM_PDF_MAX_PAGES": "2"}).pdf_max_pages == 2
    with pytest.raises(ConfigError):
        Settings.from_env({**env, "NANOBIM_PDF_MAX_PAGES": "0"})
    assert Settings.from_env(env).pdf_parse_timeout_s == 30.0
    assert Settings.from_env({**env, "NANOBIM_PDF_PARSE_TIMEOUT_S": "5"}).pdf_parse_timeout_s == 5


KEK = bytes(range(32))


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


def test_credential_kek_not_in_repr(env: dict[str, str]) -> None:
    env["NANOBIM_CREDENTIAL_KEK"] = _b64(KEK)
    assert _b64(KEK) not in repr(Settings.from_env(env))


def test_credential_kek_defaults_and_reads_env(env: dict[str, str]) -> None:
    loaded = Settings.from_env(env)
    assert loaded.credential_kek is None and loaded.credential_kek_id == "k1"
    env["NANOBIM_CREDENTIAL_KEK"] = _b64(KEK)
    env["NANOBIM_CREDENTIAL_KEK_ID"] = "prod_2-a"
    loaded = Settings.from_env(env)
    assert loaded.credential_kek == KEK and loaded.credential_kek_id == "prod_2-a"


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("KEK", _b64(bytes(31))),
        ("KEK", _b64(bytes(33))),
        ("KEK", "not*base64!!"),
        ("KEK", base64.urlsafe_b64encode(b"\xfb\xff" * 16).decode()),
        ("KEK", _b64(KEK)[:20] + " " + _b64(KEK)[20:]),
        ("KEK_ID", "bad id"),
        ("KEK_ID", "x" * 33),
        ("KEK_ID", "ké"),
    ],
)
def test_credential_kek_rejects_bad_values_without_echoing_them(
    env: dict[str, str], name: str, value: str
) -> None:
    env["NANOBIM_CREDENTIAL_" + name] = value
    with pytest.raises(ConfigError) as info:
        Settings.from_env(env)
    assert "NANOBIM_CREDENTIAL_" + name in str(info.value)
    assert value not in str(info.value)


@pytest.mark.parametrize(
    ("override", "evidence_limit", "other_limit"),
    [
        ("", 20 * 1024 * 1024, DEFAULT_UPLOAD_MAX_BYTES),
        ("ISSUE_EVIDENCE=500", 500, DEFAULT_UPLOAD_MAX_BYTES),
        ("DEFAULT=100", 20 * 1024 * 1024, 100),
        ("DEFAULT=100,ISSUE_EVIDENCE=500", 500, 100),
    ],
)
def test_issue_evidence_limit_is_20_mib_unless_overridden(
    env: dict[str, str], override: str, evidence_limit: int, other_limit: int
) -> None:
    env["NANOBIM_UPLOAD_MAX_BYTES"] = override
    s = Settings.from_env(env)
    assert s.max_bytes_for("ISSUE_EVIDENCE") == evidence_limit
    for purpose in PURPOSES:
        if purpose != "ISSUE_EVIDENCE":
            assert s.max_bytes_for(purpose) == other_limit

"""Typed settings loaded from the process environment (prefix ``NANOBIM_``)."""

from __future__ import annotations

import base64
import binascii
import math
import os
import re
from collections.abc import Mapping
from dataclasses import MISSING, dataclass, field
from urllib.parse import urlsplit

from nanobim_backend.domain.uploads import (
    DEFAULT_UPLOAD_MAX_BYTES,
    ISSUE_EVIDENCE_MAX_BYTES,
    PURPOSES,
)

ENV_PREFIX = "NANOBIM_"
MIN_CURSOR_SECRET_BYTES = 32
MIN_IDEMPOTENCY_RETENTION_DAYS = 7
MAX_MODULE_ID_LENGTH = 100
CREDENTIAL_KEK_BYTES = 32
DEFAULT_CREDENTIAL_KEK_ID = "k1"
_KEK_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,32}")


class ConfigError(Exception):
    """Raised at startup when required configuration is missing or empty, or a value is invalid."""

    def __init__(self, variables: tuple[str, ...]) -> None:
        self.variables = variables
        super().__init__("Missing or invalid environment variable(s): " + ", ".join(variables))


_PURPOSE_DEFAULT_MAX_BYTES: Mapping[str, int] = {"ISSUE_EVIDENCE": ISSUE_EVIDENCE_MAX_BYTES}


@dataclass(frozen=True)
class Settings:
    """Immutable application settings. Secret-bearing values are excluded from ``repr``."""

    database_url: str = field(repr=False)
    object_store_endpoint: str
    object_store_bucket: str
    oidc_issuer: str
    oidc_audience: str
    cursor_secret: str = field(repr=False)
    contracts_dir: str | None = None
    oidc_discovery_url: str | None = None
    object_store_access_key: str | None = field(default=None, repr=False)
    object_store_secret_key: str | None = field(default=None, repr=False)
    object_store_region: str = "us-east-1"
    s3_public_endpoint: str | None = None
    idempotency_retention_days: int = 7
    device_credential_ttl_days: int = 30
    idempotency_purge_interval_seconds: float = 300.0
    idempotency_purge_limit: int = 500
    upload_sweep_interval_seconds: float = 300.0
    upload_sweep_grace_seconds: float = 900.0
    upload_sweep_limit: int = 100
    model_snapshot_sweep_interval_seconds: float = 300.0
    model_snapshot_max_age_seconds: float = 3600.0
    model_snapshot_sweep_limit: int = 100
    lock_timeout_seconds: float = 10.0
    job_lease_seconds: float = 60.0
    job_heartbeat_seconds: float = 20.0
    job_sweep_interval_seconds: float = 15.0
    job_sweep_limit: int = 100
    worker_idle_poll_seconds: float = 1.0
    job_retry_base_seconds: float = 5.0
    job_retry_cap_seconds: float = 300.0
    job_staging_retention_hours: float = 24.0
    sse_replay_limit: int = 1000
    sse_heartbeat_seconds: float = 15.0
    sse_poll_seconds: float = 1.0
    sse_max_stream_seconds: float = 300.0
    license_signing_key_file: str | None = None
    license_modules: tuple[str, ...] = ()
    pdf_max_pages: int = 5000
    pdf_parse_timeout_s: float = 30.0
    upload_max_bytes: int = DEFAULT_UPLOAD_MAX_BYTES
    upload_max_bytes_by_purpose: tuple[tuple[str, int], ...] = ()
    credential_kek: bytes | None = field(default=None, repr=False)
    credential_kek_id: str = DEFAULT_CREDENTIAL_KEK_ID

    def max_bytes_for(self, purpose: str) -> int:
        """The limit for ``purpose``: env override, else built-in purpose default, else default."""
        overrides = dict(self.upload_max_bytes_by_purpose)
        if purpose in overrides:
            return overrides[purpose]
        return _PURPOSE_DEFAULT_MAX_BYTES.get(purpose, self.upload_max_bytes)

    @classmethod
    def from_env(cls, environ: Mapping[str, str] | None = None) -> Settings:
        env = os.environ if environ is None else environ
        fields = cls.__dataclass_fields__.values()
        names = tuple(f.name for f in fields if f.default is MISSING)
        values: dict[str, str] = {}
        missing: list[str] = []
        for name in names:
            key = ENV_PREFIX + name.upper()
            value = env.get(key, "").strip()
            if value:
                values[name] = value
            else:
                missing.append(key)
        if missing:
            raise ConfigError(tuple(missing))
        if len(values["cursor_secret"].encode()) < MIN_CURSOR_SECRET_BYTES:
            raise ConfigError((ENV_PREFIX + "CURSOR_SECRET",))
        contracts_dir = env.get(ENV_PREFIX + "CONTRACTS_DIR", "").strip()
        discovery_url = env.get(ENV_PREFIX + "OIDC_DISCOVERY_URL", "").strip()
        access_key = env.get(ENV_PREFIX + "OBJECT_STORE_ACCESS_KEY", "").strip()
        secret_key = env.get(ENV_PREFIX + "OBJECT_STORE_SECRET_KEY", "").strip()
        if bool(access_key) != bool(secret_key):
            raise ConfigError(
                (ENV_PREFIX + "OBJECT_STORE_ACCESS_KEY", ENV_PREFIX + "OBJECT_STORE_SECRET_KEY")
            )
        public_endpoint = _public_endpoint(env)
        region = env.get(ENV_PREFIX + "OBJECT_STORE_REGION", "").strip()
        lease = _positive(env, "job_lease_seconds", float, cls.job_lease_seconds)
        beat = _positive(env, "job_heartbeat_seconds", float, cls.job_heartbeat_seconds)
        if not beat < lease / 2:
            raise ConfigError(
                (ENV_PREFIX + "JOB_HEARTBEAT_SECONDS", ENV_PREFIX + "JOB_LEASE_SECONDS")
            )
        retry_base = _positive(env, "job_retry_base_seconds", float, cls.job_retry_base_seconds)
        retry_cap = _positive(env, "job_retry_cap_seconds", float, cls.job_retry_cap_seconds)
        if retry_cap < retry_base:
            raise ConfigError(
                (ENV_PREFIX + "JOB_RETRY_CAP_SECONDS", ENV_PREFIX + "JOB_RETRY_BASE_SECONDS")
            )
        retention_days = int(
            _positive(env, "idempotency_retention_days", int, cls.idempotency_retention_days)
        )
        if retention_days < MIN_IDEMPOTENCY_RETENTION_DAYS:
            raise ConfigError((ENV_PREFIX + "IDEMPOTENCY_RETENTION_DAYS",))
        key_file = env.get(ENV_PREFIX + "LICENSE_SIGNING_KEY_FILE", "").strip()
        upload_default, upload_overrides = _upload_limits(
            env.get(ENV_PREFIX + "UPLOAD_MAX_BYTES", "")
        )
        return cls(
            **values,
            credential_kek=_credential_kek(env.get(ENV_PREFIX + "CREDENTIAL_KEK", "")),
            credential_kek_id=_credential_kek_id(env.get(ENV_PREFIX + "CREDENTIAL_KEK_ID", "")),
            device_credential_ttl_days=int(
                _positive(env, "device_credential_ttl_days", int, cls.device_credential_ttl_days)
            ),
            pdf_max_pages=int(_positive(env, "pdf_max_pages", int, cls.pdf_max_pages)),
            pdf_parse_timeout_s=float(
                _positive(env, "pdf_parse_timeout_s", float, cls.pdf_parse_timeout_s)
            ),
            upload_max_bytes=upload_default,
            upload_max_bytes_by_purpose=upload_overrides,
            license_signing_key_file=key_file or None,
            license_modules=_modules(env.get(ENV_PREFIX + "LICENSE_MODULES", "")),
            contracts_dir=contracts_dir or None,
            oidc_discovery_url=discovery_url or None,
            object_store_access_key=access_key or None,
            object_store_secret_key=secret_key or None,
            object_store_region=region or cls.object_store_region,
            s3_public_endpoint=public_endpoint,
            idempotency_retention_days=retention_days,
            idempotency_purge_interval_seconds=_positive(
                env,
                "idempotency_purge_interval_seconds",
                float,
                cls.idempotency_purge_interval_seconds,
            ),
            idempotency_purge_limit=int(
                _positive(env, "idempotency_purge_limit", int, cls.idempotency_purge_limit)
            ),
            upload_sweep_interval_seconds=_positive(
                env, "upload_sweep_interval_seconds", float, cls.upload_sweep_interval_seconds
            ),
            upload_sweep_grace_seconds=_positive(
                env, "upload_sweep_grace_seconds", float, cls.upload_sweep_grace_seconds
            ),
            upload_sweep_limit=int(
                _positive(env, "upload_sweep_limit", int, cls.upload_sweep_limit)
            ),
            model_snapshot_sweep_interval_seconds=_positive(
                env,
                "model_snapshot_sweep_interval_seconds",
                float,
                _positive(
                    env, "upload_sweep_interval_seconds", float, cls.upload_sweep_interval_seconds
                ),
            ),
            model_snapshot_max_age_seconds=_positive(
                env, "model_snapshot_max_age_seconds", float, cls.model_snapshot_max_age_seconds
            ),
            model_snapshot_sweep_limit=int(
                _positive(env, "model_snapshot_sweep_limit", int, cls.model_snapshot_sweep_limit)
            ),
            lock_timeout_seconds=_positive(
                env, "lock_timeout_seconds", float, cls.lock_timeout_seconds
            ),
            job_lease_seconds=lease,
            job_heartbeat_seconds=beat,
            job_sweep_interval_seconds=_positive(
                env, "job_sweep_interval_seconds", float, cls.job_sweep_interval_seconds
            ),
            job_sweep_limit=int(_positive(env, "job_sweep_limit", int, cls.job_sweep_limit)),
            worker_idle_poll_seconds=_positive(
                env, "worker_idle_poll_seconds", float, cls.worker_idle_poll_seconds
            ),
            job_retry_base_seconds=retry_base,
            job_retry_cap_seconds=retry_cap,
            job_staging_retention_hours=_positive(
                env, "job_staging_retention_hours", float, cls.job_staging_retention_hours
            ),
            sse_replay_limit=int(_positive(env, "sse_replay_limit", int, cls.sse_replay_limit)),
            sse_heartbeat_seconds=_positive(
                env, "sse_heartbeat_seconds", float, cls.sse_heartbeat_seconds
            ),
            sse_poll_seconds=_positive(env, "sse_poll_seconds", float, cls.sse_poll_seconds),
            sse_max_stream_seconds=_positive(
                env, "sse_max_stream_seconds", float, cls.sse_max_stream_seconds
            ),
        )


def _credential_kek(raw: str) -> bytes | None:
    """Optional KEK: standard base64 of exactly 32 bytes; the value is never echoed."""
    key = ENV_PREFIX + "CREDENTIAL_KEK"
    raw = raw.strip()
    if not raw:
        return None
    try:
        kek = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError):
        raise ConfigError((key,)) from None
    if len(kek) != CREDENTIAL_KEK_BYTES:
        raise ConfigError((key,))
    return kek


def _credential_kek_id(raw: str) -> str:
    """Identifier stored beside ciphertexts: ``[A-Za-z0-9_-]{1,32}``, default ``k1``."""
    raw = raw.strip()
    if not raw:
        return DEFAULT_CREDENTIAL_KEK_ID
    if not _KEK_ID_PATTERN.fullmatch(raw):
        raise ConfigError((ENV_PREFIX + "CREDENTIAL_KEK_ID",))
    return raw


def _public_endpoint(env: Mapping[str, str]) -> str | None:
    """Optional absolute http(s) URL that presigned URLs are issued for."""
    key = ENV_PREFIX + "S3_PUBLIC_ENDPOINT"
    raw = env.get(key, "").strip()
    if not raw:
        return None
    try:
        parts = urlsplit(raw)
        valid = parts.scheme in ("http", "https") and bool(parts.hostname)
        parts.port  # noqa: B018 - raises ValueError for a malformed port
    except ValueError:
        valid = False
    if not valid:
        raise ConfigError((key,))
    return raw


def _upload_limits(raw: str) -> tuple[int, tuple[tuple[str, int], ...]]:
    """``DEFAULT=n,PURPOSE=n,…``: a default plus per-purpose overrides, all positive integers."""
    key = ENV_PREFIX + "UPLOAD_MAX_BYTES"
    default = DEFAULT_UPLOAD_MAX_BYTES
    overrides: dict[str, int] = {}
    for part in (p.strip() for p in raw.split(",")):
        if not part:
            continue
        name, sep, number = part.partition("=")
        name, number = name.strip(), number.strip()
        if not sep or not number.isascii() or not number.isdigit() or int(number) <= 0:
            raise ConfigError((key,))
        if name == "DEFAULT":
            default = int(number)
        elif name in PURPOSES:
            overrides[name] = int(number)
        else:
            raise ConfigError((key,))
    return default, tuple(sorted(overrides.items()))


def _modules(raw: str) -> tuple[str, ...]:
    """Comma-separated module ids: trimmed, empty items dropped, unique, 1-100 characters each."""
    key = ENV_PREFIX + "LICENSE_MODULES"
    items = tuple(item for item in (part.strip() for part in raw.split(",")) if item)
    if len(set(items)) != len(items) or any(len(i) > MAX_MODULE_ID_LENGTH for i in items):
        raise ConfigError((key,))
    return items


def _positive(
    env: Mapping[str, str], name: str, convert: type[int] | type[float], default: float
) -> float:
    """Optional positive finite number; unparseable, zero, negative, inf or nan is a ConfigError."""
    key = ENV_PREFIX + name.upper()
    raw = env.get(key, "").strip()
    if not raw:
        return default
    try:
        value = convert(raw)
    except ValueError:
        raise ConfigError((key,)) from None
    if not (math.isfinite(value) and value > 0):
        raise ConfigError((key,))
    return value

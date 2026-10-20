"""Typed settings loaded from the process environment (prefix ``NANOBIM_``)."""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import MISSING, dataclass, field

ENV_PREFIX = "NANOBIM_"


class ConfigError(Exception):
    """Raised at startup when required configuration is missing or empty."""

    def __init__(self, variables: tuple[str, ...]) -> None:
        self.variables = variables
        super().__init__("Missing required environment variable(s): " + ", ".join(variables))


@dataclass(frozen=True)
class Settings:
    """Immutable application settings. Secret-bearing values are excluded from ``repr``."""

    database_url: str = field(repr=False)
    object_store_endpoint: str
    object_store_bucket: str
    oidc_issuer: str
    oidc_audience: str
    contracts_dir: str | None = None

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
        contracts_dir = env.get(ENV_PREFIX + "CONTRACTS_DIR", "").strip()
        return cls(**values, contracts_dir=contracts_dir or None)

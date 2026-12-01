"""Read-only registry over the JSON Schemas, OpenAPI and operation catalog in docs/prd/contracts."""

from __future__ import annotations

import csv
import json
import os
import re
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date
from functools import cache
from pathlib import Path
from types import MappingProxyType
from typing import Any

import yaml
from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012
from rfc3339_validator import validate_rfc3339

from nanobim_backend.app.errors import FieldError
from nanobim_backend.app.messages import message_for

BASE_URI = "https://contracts.nanobim.invalid/schemas/"
BASELINE = "SCHEMA_BASELINE"
HTTP_METHODS = ("get", "put", "post", "delete", "patch", "head", "options")
_FIELD_CODES = {
    "required": "required",
    "type": "type",
    "format": "format",
    "enum": "enum",
    "const": "enum",
    "minimum": "minimum",
    "exclusiveMinimum": "minimum",
    "maximum": "maximum",
    "exclusiveMaximum": "maximum",
    "minLength": "minLength",
    "maxLength": "maxLength",
    "additionalProperties": "additionalProperties",
    "unevaluatedProperties": "additionalProperties",
    "pattern": "pattern",
}


def default_contracts_dir() -> Path:
    """``NANOBIM_CONTRACTS_DIR`` when set, else the in-repo contract package."""
    configured = os.environ.get("NANOBIM_CONTRACTS_DIR", "").strip()
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parents[5] / "docs" / "prd" / "contracts"


class ContractError(Exception):
    """The contract package is unusable or the requested contract entry is not available."""


@dataclass(frozen=True)
class Operation:
    operation_id: str
    method: str
    path: str
    contract_status: str
    request_schema: str | None
    response_schema: str | None
    status_codes: tuple[int, ...]
    response_schemas: Mapping[int, str | None]


_FULL_DATE = re.compile(r"\d{4}-\d{2}-\d{2}", re.ASCII)


def _format_checker() -> FormatChecker:
    checker = FormatChecker(formats=())

    @checker.checks("uuid")
    def is_uuid(value: object) -> bool:
        if not isinstance(value, str):
            return True
        try:
            return str(uuid.UUID(value)) == value.lower()
        except ValueError:
            return False

    @checker.checks("date-time")
    def is_date_time(value: object) -> bool:
        if not isinstance(value, str):
            return True
        # RFC 3339 allows lowercase "t"/"z"; the validator package only accepts uppercase.
        return bool(validate_rfc3339(value.upper()))

    @checker.checks("date")
    def is_date(value: object) -> bool:
        if not isinstance(value, str):
            return True
        # RFC 3339 full-date only; ``date.fromisoformat`` alone also takes "20261020" and weeks.
        if _FULL_DATE.fullmatch(value) is None:
            return False
        try:
            date.fromisoformat(value)
        except ValueError:
            return False
        return True

    return checker


def json_pointer(parts: Any) -> str:
    return "".join("/" + str(p).replace("~", "~0").replace("/", "~1") for p in parts)


def _schema_name(ref: str) -> str:
    return Path(ref.split("#", 1)[0]).stem


class ContractRegistry:
    def __init__(self, contracts_dir: Path) -> None:
        schema_dir = contracts_dir / "schemas"
        files = sorted(schema_dir.glob("*.json"))
        if not files:
            raise ContractError(f"no schemas found in {schema_dir}")
        self._schemas: dict[str, Any] = {
            f.stem: json.loads(f.read_text(encoding="utf-8")) for f in files
        }
        self._registry: Registry[Any] = Registry().with_resources(
            (BASE_URI + f"{name}.json", Resource.from_contents(schema, DRAFT202012))
            for name, schema in self._schemas.items()
        )
        self._formats = _format_checker()
        self._validators: dict[str, Draft202012Validator] = {}
        self._operations = self._load_operations(contracts_dir)

    @property
    def schema_names(self) -> tuple[str, ...]:
        return tuple(self._schemas)

    def _validator(self, schema_name: str) -> Draft202012Validator:
        validator = self._validators.get(schema_name)
        if validator is None:
            if schema_name not in self._schemas:
                raise ContractError(f"unknown schema {schema_name!r}")
            validator = Draft202012Validator(
                {"$ref": f"{BASE_URI}{schema_name}.json"},
                registry=self._registry,
                format_checker=self._formats,
            )
            self._validators[schema_name] = validator
        return validator

    def validate(self, schema_name: str, instance: object) -> list[FieldError]:
        errors = sorted(
            self._validator(schema_name).iter_errors(instance),
            key=lambda e: (json_pointer(e.absolute_path), e.message),
        )
        return [
            FieldError(
                path=json_pointer(e.absolute_path),
                code=code,
                message=message_for(code),
            )
            for e in errors
            for code in [_FIELD_CODES.get(str(e.validator), "invalid")]
        ]

    @staticmethod
    def _load_operations(contracts_dir: Path) -> dict[str, Operation]:
        with (contracts_dir / "operation-catalog.csv").open(encoding="utf-8-sig", newline="") as f:
            catalog = {row["operationId"]: row for row in csv.DictReader(f)}
        spec = yaml.safe_load((contracts_dir / "openapi.yaml").read_text(encoding="utf-8"))
        declared: dict[str, dict[int, str | None]] = {}
        for item in spec.get("paths", {}).values():
            for method in HTTP_METHODS:
                op = item.get(method)
                if not op:
                    continue
                responses: dict[int, str | None] = {}
                for status, response in op.get("responses", {}).items():
                    ref = (
                        response.get("content", {})
                        .get("application/json", {})
                        .get("schema", {})
                        .get("$ref")
                    )
                    responses[int(status)] = _schema_name(ref) if ref else None
                declared[op["operationId"]] = responses
        operations: dict[str, Operation] = {}
        for op_id, row in catalog.items():
            responses = declared.get(op_id, {})
            operations[op_id] = Operation(
                operation_id=op_id,
                method=row["method"],
                path=row["path"],
                contract_status=row["contractStatus"],
                request_schema=row["requestSchema"] or None,
                response_schema=row["responseSchema"] or None,
                status_codes=tuple(sorted(responses)),
                response_schemas=MappingProxyType(dict(responses)),
            )
        return operations

    def operation(self, operation_id: str) -> Operation:
        op = self._operations.get(operation_id)
        if op is None:
            raise ContractError(f"unknown operation {operation_id!r}")
        if op.contract_status != BASELINE:
            raise ContractError(
                f"operation {operation_id!r} is {op.contract_status}, not {BASELINE}"
            )
        return op


@cache
def _cached(contracts_dir: Path) -> ContractRegistry:
    return ContractRegistry(contracts_dir)


def get_registry(contracts_dir: str | Path | None = None) -> ContractRegistry:
    """Load once per directory and reuse; ``None`` means the in-repo contract package."""
    return _cached(Path(contracts_dir) if contracts_dir else default_contracts_dir())

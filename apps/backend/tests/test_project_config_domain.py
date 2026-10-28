"""Pure project config rules: registry, resolution, publish validation, migration literals."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from typing import Any

import pytest

from nanobim_backend.domain.project_config import (
    PROJECT_OVERRIDE,
    REGISTRY,
    TENANT_DEFAULT,
    overrides_of,
    resolve,
    validate_publish,
)
from nanobim_backend.domain.settings import effective_hash, merge_values

MIGRATION = (
    Path(__file__).parents[1]
    / "src/nanobim_backend/infra/migrations/versions/0024_project_config_versions.py"
)


def entry(key: str, value: object, **extra: object) -> dict[str, object]:
    return {"key": key, "value": value, **extra}


def test_defaults_are_sorted_and_tenant_origin() -> None:
    assert resolve({}) == [
        {"key": "rounding.area.decimals", "value": 2, "origin": TENANT_DEFAULT},
        {"key": "rounding.length.decimals", "value": 0, "origin": TENANT_DEFAULT},
        {"key": "rounding.mode", "value": "HALF_UP", "origin": TENANT_DEFAULT},
        {"key": "rounding.volume.decimals", "value": 3, "origin": TENANT_DEFAULT},
    ]


def test_override_sets_origin_and_unknown_keys_are_dropped() -> None:
    values = resolve({"rounding.area.decimals": 3, "gone.key": 1})
    assert [v["key"] for v in values] == sorted(REGISTRY)
    assert {v["key"]: v["origin"] for v in values} == {
        "rounding.area.decimals": PROJECT_OVERRIDE,
        "rounding.length.decimals": TENANT_DEFAULT,
        "rounding.mode": TENANT_DEFAULT,
        "rounding.volume.decimals": TENANT_DEFAULT,
    }
    assert overrides_of(values) == {"rounding.area.decimals": 3}


def test_override_equal_to_default_changes_the_hash() -> None:
    assert effective_hash(resolve({"rounding.area.decimals": 2})) != effective_hash(resolve({}))


def test_null_removes_an_override() -> None:
    merged = merge_values({"rounding.area.decimals": 3}, [entry("rounding.area.decimals", None)])
    assert resolve(merged) == resolve({})


def test_frozen_migration_literals_match_the_domain() -> None:
    spec = importlib.util.spec_from_file_location("migration_0024", MIGRATION)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert json.loads(module.DEFAULT_VALUES) == resolve({})
    assert (
        json.dumps(resolve({}), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        == module.DEFAULT_VALUES
    )
    assert effective_hash(resolve({})) == module.DEFAULT_HASH


@pytest.mark.parametrize(
    ("value", "code"),
    [
        (7, "maximum"),
        (-1, "minimum"),
        (True, "type"),
        (2.0, "type"),
        (2.5, "type"),
        ("2", "type"),
        (0, None),
        (6, None),
        (None, None),
    ],
)
def test_decimals_validation(value: object, code: str | None) -> None:
    problems = validate_publish([entry("rounding.length.decimals", value)], "r")
    assert problems == ([] if code is None else [("/values/0/value", code)])


@pytest.mark.parametrize(
    ("value", "code"),
    [("HALF_UP", None), ("HALF_EVEN", None), ("FLOOR", "enum"), (1, "type"), (True, "type")],
)
def test_mode_validation(value: object, code: str | None) -> None:
    problems = validate_publish([entry("rounding.mode", value)], "r")
    assert problems == ([] if code is None else [("/values/0/value", code)])


def test_every_problem_is_collected_without_values() -> None:
    secret = "sk-" + "a" * 20
    values: list[dict[str, Any]] = [
        entry("no.such.key", 1),
        entry("rounding.area.decimals", 1),
        entry("rounding.area.decimals", 2),
        entry("rounding.length.decimals", 7),
        entry("rounding.mode", "FLOOR"),
        entry("rounding.volume.decimals", 1, unit="mm"),
        entry("rounding.mode", secret),
    ]
    problems = validate_publish(values, "x" * 2001)
    assert problems == [
        ("/reason", "maxLength"),
        ("/values/0/key", "additionalProperties"),
        ("/values/2/key", "invalid"),
        ("/values/3/value", "maximum"),
        ("/values/4/value", "enum"),
        ("/values/5/unit", "additionalProperties"),
        ("/values/6/key", "invalid"),
        ("/values/6/value", "invalid"),
    ]
    assert secret not in repr(problems)


def test_more_than_100_entries() -> None:
    values = [entry("rounding.mode", "HALF_UP")] * 101
    assert validate_publish(values, "r") == [("/values", "maxItems")]
    assert validate_publish(values[:100], "r") != []  # duplicates, but no maxItems
    assert ("/values", "maxItems") not in validate_publish(values[:100], "r")


def test_long_string_value() -> None:
    assert validate_publish([entry("rounding.mode", "x" * 2001)], "r") == [
        ("/values/0/value", "maxLength")
    ]

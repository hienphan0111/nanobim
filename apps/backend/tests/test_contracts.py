import csv
import json
from pathlib import Path
from typing import Any

import pytest

from nanobim_backend.app.contracts import ContractError, default_contracts_dir, get_registry

EXAMPLES = default_contracts_dir() / "examples"


def load(name: str) -> dict[str, Any]:
    data: dict[str, Any] = json.loads((EXAMPLES / f"{name}.json").read_text(encoding="utf-8"))
    return data


@pytest.mark.parametrize("name", ["job", "error", "issue"])
def test_examples_validate(name: str) -> None:
    assert get_registry().validate(name, load(name)) == []


def test_registry_is_cached() -> None:
    assert get_registry() is get_registry()


def test_invalid_job_yields_json_pointer_paths() -> None:
    job = load("job") | {"state": "DONE", "progress": 1.5}
    errors = get_registry().validate("job", job)
    assert {e.path for e in errors} == {"/state", "/progress"}


def test_relative_ref_into_common_is_resolved() -> None:
    job = load("job") | {"error": {"code": "X"}}
    paths = {e.path for e in get_registry().validate("job", job)}
    assert "/error" in paths


def test_formats_are_checked() -> None:
    assert get_registry().validate("job", load("job") | {"jobId": "nope"})
    err = load("error")
    assert get_registry().validate("error", err | {"correlationId": "nope"})


def test_get_job_operation() -> None:
    op = get_registry().operation("getJob")
    assert (op.method, op.path) == ("GET", "/projects/{projectId}/jobs/{jobId}")
    assert op.response_schema == "job"
    assert 200 in op.status_codes
    assert op.response_schemas[200] == "job"
    assert op.response_schemas[404] == "error"


def test_design_catalog_only_operation_raises() -> None:
    path = default_contracts_dir() / "operation-catalog.csv"
    with path.open(encoding="utf-8-sig", newline="") as f:
        design = next(
            r["operationId"] for r in csv.DictReader(f) if r["contractStatus"] != "SCHEMA_BASELINE"
        )
    with pytest.raises(ContractError):
        get_registry().operation(design)


def test_unknown_operation_raises() -> None:
    with pytest.raises(ContractError):
        get_registry().operation("nope")


def test_every_shared_api_baseline_operation_resolves() -> None:
    registry = get_registry()
    with (default_contracts_dir() / "operation-catalog.csv").open(
        encoding="utf-8-sig", newline=""
    ) as f:
        rows = [
            r
            for r in csv.DictReader(f)
            if r["contractStatus"] == "SCHEMA_BASELINE" and r["boundary"] == "SHARED_API"
        ]
    assert rows
    for row in rows:
        assert registry.operation(row["operationId"]).status_codes, row["operationId"]


@pytest.mark.parametrize(
    ("value", "valid"),
    [("2026-10-20T12:30:00+00:60", False), ("2026-10-20t12:30:00z", True)],
)
def test_date_time_is_rfc3339(value: str, valid: bool) -> None:
    errors = get_registry().validate("issue", load("issue") | {"createdAt": value})
    assert (errors == []) is valid
    assert all(e.path == "/createdAt" and e.code == "format" for e in errors)


@pytest.mark.parametrize(
    ("value", "valid"),
    [("2026-10-20", True), ("2026-02-30", False), ("20261020", False), ("2026-W43-2", False)],
)
def test_date_is_rfc3339_full_date(value: str, valid: bool) -> None:
    errors = get_registry().validate("project", load("project") | {"startDate": value})
    assert (errors == []) is valid
    assert all(e.path == "/startDate" and e.code == "format" for e in errors)


def test_operation_is_immutable() -> None:
    op = get_registry().operation("getJob")
    with pytest.raises(TypeError):
        op.response_schemas[200] = None  # type: ignore[index]  # asserting mutation is rejected
    with pytest.raises(AttributeError):
        op.path = "/x"  # type: ignore[misc]  # asserting frozen dataclass rejects assignment
    assert get_registry().operation("getJob").response_schemas[200] == "job"


def test_default_contracts_dir_honours_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.delenv("NANOBIM_CONTRACTS_DIR", raising=False)
    repo = default_contracts_dir()
    assert repo.name == "contracts"
    monkeypatch.setenv("NANOBIM_CONTRACTS_DIR", str(tmp_path))
    assert default_contracts_dir() == tmp_path

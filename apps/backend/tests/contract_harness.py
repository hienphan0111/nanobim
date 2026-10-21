"""Reusable contract check for implemented routes (PY-7)."""

from __future__ import annotations

from pathlib import Path

import httpx
from fastapi import FastAPI

from nanobim_backend.app.contracts import ContractRegistry, get_registry

SERVER_BASE_PATH = "/v2"  # openapi.yaml server base; paths in the spec are relative to it


def assert_route_matches_contract(
    app: FastAPI,
    operation_id: str,
    response: httpx.Response | None = None,
    *,
    registry: ContractRegistry | None = None,
    contracts_dir: Path | None = None,
) -> None:
    """Assert the route exists as cataloged and, if given, that ``response`` honors openapi.yaml."""
    if registry is None:
        registry = get_registry(contracts_dir) if contracts_dir else app.state.contracts
    op = registry.operation(operation_id)
    paths = app.openapi()["paths"]
    methods_for_path = [
        {m.upper() for m in paths[p]} for p in (op.path, SERVER_BASE_PATH + op.path) if p in paths
    ]
    assert methods_for_path, f"{operation_id}: no route at {op.path}"
    assert any(op.method in m for m in methods_for_path), (
        f"{operation_id}: route {op.path} does not accept {op.method}"
    )
    if response is None:
        return
    status = response.status_code
    assert status in op.status_codes, (
        f"{operation_id}: status {status} not declared (declared {list(op.status_codes)})"
    )
    schema = op.response_schemas[status]
    if schema is not None:
        errors = registry.validate(schema, response.json())
        assert errors == [], f"{operation_id}: body violates {schema}: {errors}"

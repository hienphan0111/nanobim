"""Architecture rules: domain stays pure, app stays free of the HTTP framework."""

import ast
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "src" / "nanobim_backend"

DOMAIN_FORBIDDEN = (
    "fastapi",
    "sqlalchemy",
    "alembic",
    "psycopg",
    "starlette",
    "nanobim_backend.api",
    "nanobim_backend.app",
    "nanobim_backend.infra",
    "nanobim_backend.worker",
)
APP_FORBIDDEN = ("fastapi", "starlette")


def imported_modules(source: str) -> set[str]:
    modules: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            modules.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            modules.add(node.module)
            modules.update(f"{node.module}.{alias.name}" for alias in node.names)
    return modules


def violations(source: str, forbidden: tuple[str, ...]) -> list[str]:
    return sorted(
        m
        for m in imported_modules(source)
        if any(m == f or m.startswith(f + ".") for f in forbidden)
    )


def package_violations(package: str, forbidden: tuple[str, ...]) -> list[str]:
    found: list[str] = []
    for path in (SRC / package).rglob("*.py"):
        found.extend(f"{path.name}: {m}" for m in violations(path.read_text(), forbidden))
    return found


def test_domain_is_pure() -> None:
    assert package_violations("domain", DOMAIN_FORBIDDEN) == []


def test_app_does_not_import_http_framework() -> None:
    assert package_violations("app", APP_FORBIDDEN) == []


def test_checker_flags_sqlalchemy_in_domain() -> None:
    assert violations("import sqlalchemy\n", DOMAIN_FORBIDDEN) == ["sqlalchemy"]
    assert violations("from sqlalchemy.orm import Session\n", DOMAIN_FORBIDDEN)
    assert violations("from nanobim_backend import infra\n", DOMAIN_FORBIDDEN)
    assert violations("from nanobim_backend.infra.config import Settings\n", DOMAIN_FORBIDDEN)


def test_checker_flags_fastapi_in_app() -> None:
    assert violations("from fastapi import FastAPI\n", APP_FORBIDDEN)


def test_checker_allows_clean_source() -> None:
    assert violations("import dataclasses\nfrom decimal import Decimal\n", DOMAIN_FORBIDDEN) == []

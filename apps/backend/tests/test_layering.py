"""Architecture rules: domain stays pure, app stays free of the HTTP framework."""

import ast
from importlib.util import resolve_name
from pathlib import Path

import pytest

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
APP_FORBIDDEN = (
    "fastapi",
    "starlette",
    "sqlalchemy",
    "psycopg",
    "alembic",
    "nanobim_backend.infra",
    "nanobim_backend.api",
    "nanobim_backend.worker",
)


def imported_modules(source: str, package: str) -> set[str]:
    modules: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            modules.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            module = resolve_name("." * node.level + (node.module or ""), package)
            modules.add(module)
            modules.update(f"{module}.{alias.name}" for alias in node.names)
    return modules


def violations(source: str, forbidden: tuple[str, ...], package: str) -> list[str]:
    return sorted(
        m
        for m in imported_modules(source, package)
        if any(m == f or m.startswith(f + ".") for f in forbidden)
    )


def package_violations(package: str, forbidden: tuple[str, ...]) -> list[str]:
    found: list[str] = []
    for path in (SRC / package).rglob("*.py"):
        module_package = ".".join(path.parent.relative_to(SRC.parent).parts)
        found.extend(
            f"{path.relative_to(SRC).as_posix()}: {m}"
            for m in violations(path.read_text(encoding="utf-8"), forbidden, module_package)
        )
    return found


def test_domain_is_pure() -> None:
    assert package_violations("domain", DOMAIN_FORBIDDEN) == []


def test_app_does_not_import_framework_or_infrastructure() -> None:
    assert package_violations("app", APP_FORBIDDEN) == []


def test_checker_flags_sqlalchemy_in_domain() -> None:
    package = "nanobim_backend.domain"
    assert violations("import sqlalchemy\n", DOMAIN_FORBIDDEN, package) == ["sqlalchemy"]
    assert violations("from sqlalchemy.orm import Session\n", DOMAIN_FORBIDDEN, package)
    assert violations("from nanobim_backend import infra\n", DOMAIN_FORBIDDEN, package)
    assert violations(
        "from nanobim_backend.infra.config import Settings\n", DOMAIN_FORBIDDEN, package
    )


@pytest.mark.parametrize(
    ("relative_path", "source", "forbidden_module"),
    [
        ("domain/rules.py", "from ..infra.config import Settings", "nanobim_backend.infra.config"),
        ("domain/__init__.py", "from .. import api", "nanobim_backend.api"),
        ("domain/nested/rules.py", "from ...app import use_case", "nanobim_backend.app"),
        ("domain/nested/__init__.py", "from ... import worker", "nanobim_backend.worker"),
    ],
)
def test_checker_flags_relative_layer_imports(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    relative_path: str,
    source: str,
    forbidden_module: str,
) -> None:
    root = tmp_path / "nanobim_backend"
    path = root / relative_path
    path.parent.mkdir(parents=True)
    path.write_text(source, encoding="utf-8")
    monkeypatch.setattr(__name__ + ".SRC", root)
    assert f"{relative_path}: {forbidden_module}" in package_violations("domain", DOMAIN_FORBIDDEN)


def test_checker_flags_fastapi_in_app() -> None:
    assert violations("from fastapi import FastAPI\n", APP_FORBIDDEN, "nanobim_backend.app")


def test_checker_allows_clean_source() -> None:
    assert (
        violations(
            "import dataclasses\nfrom decimal import Decimal\nfrom . import rules\n"
            "from .. import shared\n",
            DOMAIN_FORBIDDEN,
            "nanobim_backend.domain.nested",
        )
        == []
    )


@pytest.mark.parametrize(
    "source",
    [
        "import sqlalchemy\n",
        "from sqlalchemy.orm import Session\n",
        "from nanobim_backend.infra import jobs_repo\n",
        "from ..infra.jobs_repo import SqlJobRepository\n",
        "from nanobim_backend.api import main\n",
    ],
)
def test_checker_flags_infrastructure_in_app(source: str) -> None:
    assert violations(source, APP_FORBIDDEN, "nanobim_backend.app")

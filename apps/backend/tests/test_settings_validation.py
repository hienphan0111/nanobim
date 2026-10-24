"""saveSettings body validation and merge (pure)."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

import pytest

from nanobim_backend.domain.provider_credentials import format_ref
from nanobim_backend.domain.settings import (
    credential_ref_problems,
    looks_like_secret,
    merge_values,
    validate_save,
)


def one(kind: str, key: str, value: object) -> list[tuple[str, str]]:
    return validate_save(kind, kind, [{"key": key, "value": value}], [])


@pytest.mark.parametrize(
    ("kind", "key", "value"),
    [
        ("USER", "ui.density", "COMPACT"),
        ("USER", "ui.theme", "dark"),
        ("USER", "ui.language", "vi"),
        ("USER", "ui.timezoneDisplay", "Asia/Ho_Chi_Minh"),
        ("USER", "ui.panelRatio", 0.4),
        ("USER", "notify.toast.issue_assigned", False),
        ("TENANT", "provider.kind", "openai_compatible"),
        ("TENANT", "provider.baseUrl", "https://llm.example.com/v1"),
        ("TENANT", "provider.model.default", "m"),
        ("TENANT", "provider.egress.projectDocuments", True),
        ("TENANT", "provider.budget.monthlyTokens", 0),
        ("TENANT", "provider.budget.monthlyCostUsd", 12.5),
        ("TENANT", "provider.budget.monthlyCostUsd", 10),
        ("USER", "ui.theme", None),
    ],
)
def test_valid_entries(kind: str, key: str, value: object) -> None:
    assert one(kind, key, value) == []


@pytest.mark.parametrize(
    ("kind", "key", "value", "code"),
    [
        ("USER", "ui.density", "TIGHT", "enum"),
        ("USER", "ui.density", 3, "type"),
        ("USER", "ui.theme", "", "minLength"),
        ("USER", "ui.timezoneDisplay", "Mars/Base", "format"),
        ("USER", "ui.timezoneDisplay", "../etc/passwd", "format"),
        ("USER", "ui.panelRatio", 0, "minimum"),
        ("USER", "ui.panelRatio", 1, "maximum"),
        ("USER", "ui.panelRatio", True, "type"),
        ("USER", "notify.toast.issue_assigned", "yes", "type"),
        ("TENANT", "provider.kind", "gemini", "enum"),
        ("TENANT", "provider.baseUrl", "http://x.example", "format"),
        ("TENANT", "provider.baseUrl", "https://", "format"),
        ("TENANT", "provider.budget.monthlyTokens", -1, "minimum"),
        ("TENANT", "provider.budget.monthlyTokens", 1.5, "type"),
        ("TENANT", "provider.budget.monthlyCostUsd", -0.01, "minimum"),
        ("TENANT", "provider.budget.monthlyCostUsd", 1.234, "format"),
        ("TENANT", "provider.egress.projectDocuments", 1, "type"),
        ("USER", "ui.theme", "x" * 2001, "maxLength"),
    ],
)
def test_invalid_values(kind: str, key: str, value: object, code: str) -> None:
    assert one(kind, key, value) == [("/values/0/value", code)]


@pytest.mark.parametrize(
    ("kind", "key"),
    [
        ("USER", "provider.kind"),
        ("TENANT", "ui.density"),
        ("PROJECT", "ui.density"),
        ("USER", "notify.toast.Bad"),
        ("USER", "notify.toast."),
        ("USER", "unknown"),
    ],
)
def test_unknown_keys(kind: str, key: str) -> None:
    assert one(kind, key, True) == [("/values/0/key", "additionalProperties")]


def test_duplicate_key() -> None:
    values = [{"key": "ui.theme", "value": "a"}, {"key": "ui.theme", "value": "b"}]
    assert validate_save("USER", "USER", values, []) == [("/values/1/key", "invalid")]


def test_body_level_problems() -> None:
    assert validate_save("USER", "TENANT", [], []) == [("/scope", "invalid")]
    assert validate_save("USER", "DEVICE", [], []) == [("/scope", "invalid")]
    assert validate_save("USER", "USER", [], ["ref"]) == [("/credentialRefs", "invalid")]


def test_entry_limit() -> None:
    values = [{"key": f"notify.toast.t{i}", "value": True} for i in range(101)]
    assert validate_save("USER", "USER", values, []) == [("/values", "maxItems")]
    assert validate_save("USER", "USER", values[:100], []) == []


@pytest.mark.parametrize(
    "secret",
    [
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
        "eyJhbGciOi.x.y",
        "-----BEGIN PRIVATE KEY-----",
        "x -----BEGIN RSA",
        "Bearer abc",
        "bearer abc",
        "sk-abc",
        "sk-ant-abc",
        "https://u:p@host",
        "https://token@host/x",
    ],
)
def test_secret_screen(secret: str) -> None:
    assert looks_like_secret(secret)
    assert one("USER", "ui.theme", secret) == [("/values/0/value", "invalid")]


@pytest.mark.parametrize("fine", ["dark", "https://host/a@b", "skin", "eyJ", "Bearers"])
def test_secret_screen_allows_ordinary_strings(fine: str) -> None:
    assert not looks_like_secret(fine)


def test_base_url_with_userinfo_is_invalid_secret() -> None:
    assert one("TENANT", "provider.baseUrl", "https://u:p@host") == [("/values/0/value", "invalid")]


def test_merge_overwrites_and_removes() -> None:
    merged = merge_values(
        {"a": 1, "b": 2},
        [{"key": "a", "value": 5}, {"key": "b", "value": None}, {"key": "c", "value": None}],
    )
    assert merged == {"a": 5}


@pytest.mark.parametrize(
    "secret",
    [
        "https://user\t:password@host",
        "https://user\n:password@host",
        "https://user:pass\x00word@host",
        "https://us%3Aer:p%40ss@host",
        "https://us%3Aer@host",
        "https://user:password@[host",
        "https://user:password@host]",
        "plain\x7ftext",
        "a\x1fb",
    ],
)
def test_secret_screen_control_characters_and_userinfo_variants(secret: str) -> None:
    assert looks_like_secret(secret)
    assert one("USER", "ui.theme", secret) == [("/values/0/value", "invalid")]
    assert one("TENANT", "provider.baseUrl", secret) == [("/values/0/value", "invalid")]


@pytest.mark.parametrize(
    ("kind", "key"),
    [("USER", "ui.panelRatio"), ("TENANT", "provider.budget.monthlyCostUsd")],
)
def test_huge_integers_are_rejected_without_overflow(kind: str, key: str) -> None:
    assert one(kind, key, 10**400) == [("/values/0/value", "maximum")]
    assert one(kind, key, -(10**400)) == [("/values/0/value", "minimum")]
    assert one("TENANT", "provider.budget.monthlyTokens", 10**400) == [
        ("/values/0/value", "maximum")
    ]


def test_non_finite_floats_are_type_errors() -> None:
    assert one("USER", "ui.panelRatio", float("nan")) == [("/values/0/value", "type")]
    assert one("TENANT", "provider.budget.monthlyCostUsd", float("inf")) == [
        ("/values/0/value", "type")
    ]


def test_tenant_credential_refs_not_flagged_by_validate_save() -> None:
    assert validate_save("TENANT", "TENANT", [], ["cred_x"]) == []
    for kind in ("USER", "PROJECT"):
        assert validate_save(kind, kind, [], ["cred_x"]) == [("/credentialRefs", "invalid")]


@dataclass(frozen=True)
class _Cred:
    provider_kind: str
    deleted_at: datetime | None = None


def test_credential_ref_problems() -> None:
    a, b = uuid.uuid4(), uuid.uuid4()
    rows = {a: _Cred("anthropic"), b: _Cred("openai", datetime(2026, 1, 1, tzinfo=UTC))}
    ref = format_ref(a)
    assert credential_ref_problems([], rows, None) == []
    assert credential_ref_problems([ref], rows, "anthropic") == []
    invalid = [
        ([ref, ref], "anthropic", [("/credentialRefs/1", "invalid")]),
        (
            [ref, "x", format_ref(b)],
            "anthropic",
            [(f"/credentialRefs/{i}", "invalid") for i in (1, 2)],
        ),
        (["cred_x"], "anthropic", [("/credentialRefs/0", "invalid")]),
        ([format_ref(uuid.uuid4())], "anthropic", [("/credentialRefs/0", "invalid")]),
        ([format_ref(b)], "openai", [("/credentialRefs/0", "invalid")]),
        ([ref], "openai", [("/credentialRefs/0", "invalid")]),
        ([ref], None, [("/credentialRefs/0", "invalid")]),
    ]
    for refs, kind, expected in invalid:
        assert credential_ref_problems(refs, rows, kind) == expected

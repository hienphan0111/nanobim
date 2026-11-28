"""Pattern engine: parity table with check-core ``validate.test.ts`` plus performance and purity."""

from __future__ import annotations

import re
import time
from pathlib import Path

import pytest

from nanobim_backend.domain.rules.pattern import compile_pattern, is_safe_pattern

ACCEPTED = [
    "[A-Z]{1,4}-\\d{1,4}", "(ab|cd)", "(?:x|y)z", "a.b?", "[^0-9]+", "a{2,}", "\\(\\)", "a/b-c",
    "[\\d.-]+", "\\-", "[\\-a]", "[\\d_]", "a*a*a*a*a*a*a*a*a*a*b", "a?" * 10, "a" * 200,
]  # fmt: skip
REJECTED = [
    "(ab)+", "(a)\\1", "(?<n>a)", "(?<name>a)\\k<name>", "a(?=b)", "a(?!b)", "(?<=a)b", "(?<!a)b",
    "a^b", "a$", "^a", "a?" * 11, "a" * 201, "a{101}", "a{2,1}", "a{1,101}", "[a[b]]", "[ab",
    "[z-a]", "[a-\\d]", "[\\d-z]", "a{2}{3}", "(ab){2}", "\\p{L}", "\\b", "+a", "a++", "a+?",
    "(+a)", "|*", "(a", "a)", "a{", "a{x}", "a{}", "a{,2}", "a{1,2,3}", "a{1\n}", "a{1,2\r}",
    "[]", "a]", "a}", "\\", "a{0,100}" * 10,
]  # fmt: skip

# (pattern, input, expected full match)
MATCHES = [
    ("[A-Z]{1,4}-\\d{1,4}", "AB-12", True),
    ("[A-Z]{1,4}-\\d{1,4}", "ABCDE-1", False),
    ("[A-Z]{1,4}-\\d{1,4}", "xA-1x", False),
    ("(ab|cd)", "cd", True),
    ("(ab|cd)", "abcd", False),
    ("a.b?", "ax", True),
    ("a.b?", "axb", True),
    ("a.b?", "a\n", False),
    ("\\-", "-", True),
    ("a{2}", "a", False), ("a{2}", "aa", True), ("a{2}", "aaaaa", False),
    ("a{2,4}", "a", False), ("a{2,4}", "aa", True), ("a{2,4}", "aaaaa", False),
    ("a{2,}", "a", False), ("a{2,}", "aa", True), ("a{2,}", "aaaaa", True),
    ("a{0002,0004}", "a", False), ("a{0002,0004}", "aa", True), ("a{0002,0004}", "aaaaa", False),
    ("a{0}", "", True), ("a{0}", "a", False),
    ("a{100}", "a" * 99, False), ("a{100}", "a" * 100, True), ("a{100}", "a" * 101, False),
    (".", "😀", True),
    ("😀{2}", "😀😀", True),
    ("[😀-🙏]", "😁", True),
    (".", "\r", False),
    ("\\d+", "0123456789", True),
    ("\\d", "\u0661", False),
    ("\\w+", "Az09_", True),
    ("\\w", "é", False),
    ("\\s+", " \t\n\r\f\v\u00a0", True),
    ("\\s", "\u2003", False),
    ("A", "a", False),
    ("a*a*a*a*a*a*a*a*a*a*b", "aaab", True),
]  # fmt: skip


@pytest.mark.parametrize("pattern", ACCEPTED)
def test_accepts(pattern: str) -> None:
    assert is_safe_pattern(pattern)


@pytest.mark.parametrize("pattern", REJECTED)
def test_rejects(pattern: str) -> None:
    assert not is_safe_pattern(pattern)
    assert compile_pattern(pattern) is None


@pytest.mark.parametrize(("pattern", "value", "expected"), MATCHES)
def test_parity_table(pattern: str, value: str, expected: bool) -> None:
    matcher = compile_pattern(pattern)
    assert matcher is not None
    assert matcher.test(value) is expected


def test_state_cap_boundary() -> None:
    assert compile_pattern("a{0,100}" * 9) is not None
    assert compile_pattern("a{0,100}" * 9 + "a{0,99}b") is not None  # exactly 2000 states
    assert compile_pattern("a{0,100}" * 10) is None


def test_non_string_and_overlength_patterns_are_rejected() -> None:
    assert compile_pattern(None) is None
    assert compile_pattern(5) is None
    assert not is_safe_pattern("(" * 100 + ")" * 100 + "(")


def test_deep_nesting_within_length_limit_matches_like_typescript() -> None:
    matcher = compile_pattern("(" * 99 + "a" + ")" * 99)
    assert matcher is not None
    assert matcher.test("a")
    assert not matcher.test("")
    empty = compile_pattern("(" * 100 + ")" * 100)
    assert empty is not None
    assert empty.test("")
    assert not empty.test("a")


def test_pathological_patterns_run_in_linear_time() -> None:
    text = "a" * 10_000
    for pattern, expected in (
        ("a{100}a{100}", False),
        ("(a|a)a*a*", True),
        ("a*a*a*a*a*a*a*a*a*a*b", False),
    ):
        matcher = compile_pattern(pattern)
        assert matcher is not None
        t0 = time.perf_counter()
        assert matcher.test(text) is expected
        assert time.perf_counter() - t0 < 1.0, pattern


def test_domain_rules_never_import_re() -> None:
    root = Path(__file__).resolve().parent.parent / "src" / "nanobim_backend" / "domain" / "rules"
    files = list(root.glob("*.py"))
    assert files
    for f in files:
        assert not re.search(r"^\s*(import re\b|from re )", f.read_text(), re.MULTILINE), f

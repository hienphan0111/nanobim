"""Ruleset validation: cases ported from check-core ``validate.test.ts``."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from nanobim_backend.domain.rules.validate import validate_rule, validate_ruleset

GUID = "0a1b2c3d-0000-4000-8000-0123456789ab"
REPO = Path(__file__).resolve().parents[3]


def rule(**over: Any) -> dict[str, Any]:
    return {
        "ruleId": "r1", "version": 1, "title": "T", "message": "M", "severity": "HIGH",
        "check": {"kind": "REQUIRED", "field": "builtin:ALL_MODEL_MARK"},
        **over,
    }  # fmt: skip


def rset(**over: Any) -> dict[str, Any]:
    return {"rulesetId": "s", "version": 1, "title": "S", "rules": [rule()], **over}


def codes(v: object) -> list[str]:
    return [f"{e.path}:{e.code}" for e in validate_ruleset(v).errors]


def strs(n: int) -> list[str]:
    return [f"v{i}" for i in range(n)]


def pat(p: str) -> list[str]:
    return codes(rset(rules=[rule(check={"kind": "PATTERN", "field": "builtin:A", "pattern": p})]))


def test_accepts_valid() -> None:
    assert validate_ruleset(rset()).ok


def test_when_bounds() -> None:
    def w(n: int) -> list[dict[str, str]]:
        return [{"field": "builtin:A", "op": "NOT_EMPTY"} for _ in range(n)]

    assert codes(rset(rules=[rule(when=w(5))])) == []
    assert codes(rset(rules=[rule(when=w(6))])) == ["rules[0].when:WHEN_TOO_MANY"]


def test_when_may_be_omitted_or_empty_but_not_null() -> None:
    assert codes(rset(rules=[rule()])) == []
    assert codes(rset(rules=[rule(when=[])])) == []
    assert codes(rset(rules=[rule(when=None)])) == ["rules[0].when:WHEN_TOO_MANY"]


def test_in_values_bounds() -> None:
    def w(v: list[str]) -> dict[str, Any]:
        return rset(rules=[rule(when=[{"field": "builtin:A", "op": "IN", "values": v}])])

    bad = ["rules[0].when[0].values:VALUES_OUT_OF_BOUNDS"]
    assert codes(w(strs(200))) == []
    assert codes(w(strs(201))) == bad
    assert codes(w([])) == bad


def test_enum_bounds() -> None:
    def e(v: list[str]) -> dict[str, Any]:
        return rset(rules=[rule(check={"kind": "ENUM", "field": "builtin:A", "allowed": v})])

    bad = ["rules[0].check.allowed:VALUES_OUT_OF_BOUNDS"]
    assert codes(e(strs(200))) == []
    assert codes(e(strs(201))) == bad
    assert codes(e([])) == bad


def test_rules_bounds() -> None:
    def mk(n: int) -> list[dict[str, Any]]:
        return [rule(ruleId=f"r{i}") for i in range(n)]

    assert codes(rset(rules=mk(100))) == []
    assert codes(rset(rules=mk(101))) == ["rules:RULES_OUT_OF_BOUNDS"]
    assert codes(rset(rules=[])) == ["rules:RULES_OUT_OF_BOUNDS"]


def test_rule_id() -> None:
    bad = ["rules[0].ruleId:RULE_ID_INVALID"]
    assert codes(rset(rules=[rule(ruleId="a" * 64)])) == []
    assert codes(rset(rules=[rule(ruleId="a" * 65)])) == bad
    assert codes(rset(rules=[rule(ruleId="-a")])) == bad
    assert codes(rset(rules=[rule(ruleId="a\n")])) == bad


def test_version() -> None:
    assert codes(rset(version=1)) == []
    assert codes(rset(version=0)) == ["version:VERSION_INVALID"]
    assert codes(rset(version=1.5)) == ["version:VERSION_INVALID"]
    assert codes(rset(version=True)) == ["version:VERSION_INVALID"]
    assert codes(rset(rules=[rule(version=0)])) == ["rules[0].version:VERSION_INVALID"]
    assert codes(rset(rules=[rule(version=1.5)])) == ["rules[0].version:VERSION_INVALID"]


def test_version_rejects_nonfinite_and_overflowing_numbers_without_raising() -> None:
    # JSON can contain integers that overflow ECMAScript's finite Number range.
    huge = json.loads("1" + "0" * 400)
    for version in (huge, -huge, float("inf"), float("-inf"), float("nan")):
        assert codes(rset(version=version)) == ["version:VERSION_INVALID"]
        assert codes(rset(rules=[rule(version=version)])) == ["rules[0].version:VERSION_INVALID"]
    for version in (1.0, 10**100):
        assert codes(rset(version=version)) == []
        assert codes(rset(rules=[rule(version=version)])) == []


def test_text_and_severity() -> None:
    assert codes(rset(rulesetId=" ", title="")) == ["rulesetId:TEXT_EMPTY", "title:TEXT_EMPTY"]
    assert codes(rset(rules=[rule(title="", message="")])) == [
        "rules[0].title:TEXT_EMPTY",
        "rules[0].message:TEXT_EMPTY",
    ]
    assert codes(rset(rules=[rule(severity="BAD")])) == ["rules[0].severity:SEVERITY_INVALID"]


def test_field_format() -> None:
    def f(field: str) -> list[str]:
        return codes(rset(rules=[rule(check={"kind": "REQUIRED", "field": field})]))

    assert f("builtin:ALL_MODEL_MARK") == []
    assert f(f"shared:{GUID}") == []
    for bad in (f"shared:{GUID.upper()}", "builtin:mark", "foo", "builtin:A\n", f"shared:{GUID}\n"):
        assert f(bad) == ["rules[0].check.field:FIELD_INVALID"]
    assert codes(rset(rules=[rule(when=[{"field": "foo", "op": "EMPTY"}])])) == [
        "rules[0].when[0].field:FIELD_INVALID"
    ]


def test_duplicate_rule_id_flags_second_only() -> None:
    r = validate_ruleset(rset(rules=[rule(), rule()]))
    assert not r.ok
    assert [(e.rule_id, e.path, e.code) for e in r.errors] == [
        ("r1", "rules[1].ruleId", "DUPLICATE_RULE_ID")
    ]


def test_never_throws_on_garbage() -> None:
    garbage: list[object] = [
        None, 1, "x", [], {}, rset(rules="x"), rset(rules=[None, 3, {}]),
        rset(rules=[rule(when="x", check=None)]),
    ]  # fmt: skip
    for g in garbage:
        assert not validate_ruleset(g).ok


def test_validate_rule_is_per_rule() -> None:
    assert validate_rule(rule()) == []
    assert validate_rule(rule(severity="x"), 2)[0].path == "rules[2].severity"


def test_non_string_values_rejected() -> None:
    w = rset(rules=[rule(when=[{"field": "builtin:A", "op": "IN", "values": ["a", None]}])])
    assert codes(w) == ["rules[0].when[0].values:VALUES_OUT_OF_BOUNDS"]
    assert codes(rset(rules=[rule(when=[None])])) == [
        "rules[0].when[0].field:FIELD_INVALID",
        "rules[0].when[0].op:FIELD_INVALID",
    ]


def test_oversized_collections_rejected_before_entries() -> None:
    oversized = [None] * 100_000
    assert codes(rset(rules=oversized)) == ["rules:RULES_OUT_OF_BOUNDS"]
    assert codes(rset(rules=[rule(when=oversized)])) == ["rules[0].when:WHEN_TOO_MANY"]


def test_pattern_unsafe_reported() -> None:
    assert pat("(ab)+") == ["rules[0].check.pattern:PATTERN_UNSAFE"]
    assert pat("a+") == []


def test_baseline_ruleset_validates_clean() -> None:
    path = REPO / "docs" / "prd" / "contracts" / "examples" / "ruleset-version.baseline.json"
    assert codes(json.loads(path.read_text(encoding="utf-8"))) == []

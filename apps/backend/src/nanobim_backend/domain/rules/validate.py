"""Pure ruleset validator (port of check-core ``validate.ts``); never raises on malformed input.

Field and rule-id formats are checked by hand: nothing under ``domain/rules`` may use ``re``.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from nanobim_backend.domain.rules.pattern import PatternMatcher, compile_pattern
from nanobim_backend.domain.rules.types import FINDING_SEVERITIES

MAX_RULES = 100
MAX_WHEN = 5
MAX_VALUES = 200

RuleErrorCode = Literal[
    "FIELD_INVALID",
    "RULE_ID_INVALID",
    "VERSION_INVALID",
    "TEXT_EMPTY",
    "SEVERITY_INVALID",
    "WHEN_TOO_MANY",
    "VALUES_OUT_OF_BOUNDS",
    "RULES_OUT_OF_BOUNDS",
    "DUPLICATE_RULE_ID",
    "PATTERN_UNSAFE",
]


@dataclass(frozen=True)
class RuleError:
    rule_id: str | None
    path: str
    code: RuleErrorCode


@dataclass(frozen=True)
class ValidationResult:
    ok: bool
    errors: tuple[RuleError, ...] = ()


_UPPER_DIGIT_UNDERSCORE = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_")
_LOWER_DIGIT = frozenset("abcdefghijklmnopqrstuvwxyz0123456789")
_HEX = frozenset("0123456789abcdef")
_GUID_GROUPS = (8, 4, 4, 4, 12)
# ECMAScript String.prototype.trim whitespace set.
_JS_WHITESPACE = frozenset(
    "\t\n\v\f\r \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
    + "".join(chr(c) for c in range(0x2000, 0x200B))
)


def _is_guid(s: str) -> bool:
    parts = s.split("-")
    return len(parts) == 5 and all(
        len(p) == n and all(c in _HEX for c in p) for p, n in zip(parts, _GUID_GROUPS, strict=True)
    )


def _is_field(v: object) -> bool:
    if not isinstance(v, str):
        return False
    if v.startswith("builtin:"):
        name = v[len("builtin:") :]
        return name != "" and all(c in _UPPER_DIGIT_UNDERSCORE for c in name)
    if v.startswith("shared:"):
        return _is_guid(v[len("shared:") :])
    return False


def _is_rule_id(v: object) -> bool:
    if not isinstance(v, str) or not 1 <= len(v) <= 64:
        return False
    return v[0] in _LOWER_DIGIT and all(c in _LOWER_DIGIT or c == "-" for c in v[1:])


def _is_version(v: object) -> bool:
    if isinstance(v, bool) or not isinstance(v, int | float):
        return False
    try:
        return float(v).is_integer() and v >= 1
    except OverflowError:
        # JSON integers outside the finite JS Number range are invalid versions in check-core.
        return False


def _is_text(v: object) -> bool:
    return isinstance(v, str) and any(c not in _JS_WHITESPACE for c in v)


def _values_ok(v: object) -> bool:
    if not isinstance(v, list) or not 1 <= len(v) <= MAX_VALUES:
        return False
    return all(isinstance(x, str) for x in v)


def _rec(v: object) -> dict[str, object]:
    return v if isinstance(v, dict) else {}


def validate_rule(rule: object, index: int = 0) -> list[RuleError]:
    """Validate one rule. Error paths are prefixed with ``rules[index]``."""
    return validate_rule_with_pattern(rule, index)[0]


def validate_rule_with_pattern(
    rule: object, index: int = 0
) -> tuple[list[RuleError], PatternMatcher | None]:
    """Like ``validate_rule`` but also returns the matcher compiled for a PATTERN check."""
    base = f"rules[{index}]"
    r = _rec(rule)
    rule_id = r.get("ruleId")
    rid = rule_id if isinstance(rule_id, str) else None
    errors: list[RuleError] = []
    matcher: PatternMatcher | None = None

    def add(path: str, code: RuleErrorCode) -> None:
        errors.append(RuleError(rid, f"{base}.{path}", code))

    if not _is_rule_id(r.get("ruleId")):
        add("ruleId", "RULE_ID_INVALID")
    if not _is_version(r.get("version")):
        add("version", "VERSION_INVALID")
    if not _is_text(r.get("title")):
        add("title", "TEXT_EMPTY")
    if not _is_text(r.get("message")):
        add("message", "TEXT_EMPTY")
    severity = r.get("severity")
    if not (isinstance(severity, str) and severity in FINDING_SEVERITIES):
        add("severity", "SEVERITY_INVALID")

    if "when" in r:
        when = r["when"]
        if not isinstance(when, list) or len(when) > MAX_WHEN:
            add("when", "WHEN_TOO_MANY")
        else:
            for j, p in enumerate(when):
                pr = _rec(p)
                if not _is_field(pr.get("field")):
                    add(f"when[{j}].field", "FIELD_INVALID")
                op = pr.get("op")
                if op == "EQUALS":
                    if not isinstance(pr.get("value"), str):
                        add(f"when[{j}].value", "VALUES_OUT_OF_BOUNDS")
                elif op == "IN":
                    if not _values_ok(pr.get("values")):
                        add(f"when[{j}].values", "VALUES_OUT_OF_BOUNDS")
                elif op not in ("NOT_EMPTY", "EMPTY"):
                    add(f"when[{j}].op", "FIELD_INVALID")

    c = _rec(r.get("check"))
    if not _is_field(c.get("field")):
        add("check.field", "FIELD_INVALID")
    kind = c.get("kind")
    if kind in ("REQUIRED", "UNIQUE"):
        pass
    elif kind == "ENUM":
        if not _values_ok(c.get("allowed")):
            add("check.allowed", "VALUES_OUT_OF_BOUNDS")
    elif kind == "PATTERN":
        matcher = compile_pattern(c.get("pattern"))
        if matcher is None:
            add("check.pattern", "PATTERN_UNSAFE")
    else:
        add("check.kind", "FIELD_INVALID")
    return errors, matcher


def validate_ruleset(ruleset: object) -> ValidationResult:
    """Pure validator; never raises on malformed input."""
    errors: list[RuleError] = []
    s = _rec(ruleset)
    if not _is_text(s.get("rulesetId")):
        errors.append(RuleError(None, "rulesetId", "TEXT_EMPTY"))
    if not _is_version(s.get("version")):
        errors.append(RuleError(None, "version", "VERSION_INVALID"))
    if not _is_text(s.get("title")):
        errors.append(RuleError(None, "title", "TEXT_EMPTY"))
    rules = s.get("rules")
    if not isinstance(rules, list) or not 1 <= len(rules) <= MAX_RULES:
        errors.append(RuleError(None, "rules", "RULES_OUT_OF_BOUNDS"))
    if isinstance(rules, list) and len(rules) <= MAX_RULES:
        seen: set[str] = set()
        for i, rule in enumerate(rules):
            errors.extend(validate_rule(rule, i))
            rid = _rec(rule).get("ruleId")
            if isinstance(rid, str):
                if rid in seen:
                    errors.append(RuleError(rid, f"rules[{i}].ruleId", "DUPLICATE_RULE_ID"))
                seen.add(rid)
    return ValidationResult(True) if not errors else ValidationResult(False, tuple(errors))

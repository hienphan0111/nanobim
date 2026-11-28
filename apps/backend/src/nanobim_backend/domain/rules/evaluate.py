"""Pure ruleset evaluator (port of check-core ``evaluate.ts``).

Rulesets and elements are JSON-shaped (camelCase keys, as stored/streamed); rows use snake_case.
No wall-clock budget: the caller passes ``checkpoint``, invoked at least every ``CHECKPOINT_EVERY``
elements consumed and rows emitted; it may raise to abort (propagated; no partial result).

Row order is rule-major, so elements are retained until every rule has run. Only a compact
projection is kept per element (identity fields plus the values of fields the ruleset references);
the original ``parameters`` are never retained.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Final, Literal, NotRequired, TypedDict

from nanobim_backend.domain.rules.validate import _JS_WHITESPACE, validate_rule_with_pattern

REASON_CODES: Final = (
    "RULE_INVALID",
    "FIELD_NOT_IN_SNAPSHOT",
    "TIMEOUT",
    "CONDITION_FALSE",
    "PARAMETER_ABSENT",
    "EMPTY_VALUE",
    "UNSUPPORTED_VALUE_TYPE",
    "VALUE_TOO_LONG",
    "PARTIAL_SCOPE",
)
MAX_RELATED = 20
MAX_VALUE_LENGTH = 256
CHECKPOINT_EVERY = 500
STATUSES: Final = ("PASS", "FAIL", "NOT_APPLICABLE", "NOT_EVALUATED")

Status = Literal["PASS", "FAIL", "NOT_APPLICABLE", "NOT_EVALUATED"]
Scalar = str | int | float | bool | None
SnapshotState = Literal["COMPLETE", "PARTIAL"]


class Absent:
    """Sentinel for ``actual`` when the parameter is not on the element."""

    def __repr__(self) -> str:
        return "ABSENT"


class _Undefined:
    """Parameter present without a ``value`` key."""


class _NonScalar:
    """A dict/list parameter value: kept as a marker, never the payload."""


ABSENT: Final = Absent()
_UNDEFINED: Final = _Undefined()
_NON_SCALAR: Final = _NonScalar()
Actual = Scalar | Absent
Projected = Scalar | _Undefined | _NonScalar


class Expected(TypedDict):
    kind: Literal["REQUIRED", "ENUM", "PATTERN", "UNIQUE"]
    allowed: NotRequired[list[object]]
    pattern: NotRequired[str]


class Row(TypedDict):
    rule_id: object
    rule_version: object
    unique_id: object
    document_key: object
    status: Status
    severity: object
    actual: Actual
    expected: Expected
    reason: NotRequired[str]
    related_unique_ids: NotRequired[list[str]]


class Counts(TypedDict):
    PASS: int
    FAIL: int
    NOT_APPLICABLE: int
    NOT_EVALUATED: int


class RuleSummary(TypedDict):
    rule_id: object
    rule_version: object
    title: object
    severity: object
    counts: Counts


class RunStatus(TypedDict):
    status: Literal["COMPLETE", "PARTIAL"]
    reasons: list[str]


class RulesCoverage(TypedDict):
    rules: int
    evaluated_rows: int
    not_evaluated_rows: int


class Coverage(TypedDict):
    elements: object
    rules: RulesCoverage


@dataclass(frozen=True)
class ProjectedElement:
    unique_id: object
    document_key: object
    link_instance_path: object
    values: dict[str, Projected]


@dataclass(frozen=True)
class EvaluateResult:
    rows: list[Row]
    summary: list[RuleSummary]
    run: RunStatus
    coverage: Coverage


def _is_empty(v: object) -> bool:
    return v is None or (isinstance(v, str) and v.strip("".join(_JS_WHITESPACE)) == "")


def _js_len(s: str) -> int:
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def _rec(v: object) -> Mapping[str, object]:
    return v if isinstance(v, dict) else {}


def _referenced_fields(rules: list[object]) -> frozenset[str]:
    """Fields read by any rule's ``check`` or ``when``."""
    out: set[str] = set()
    for rule in rules:
        r = _rec(rule)
        f = _rec(r.get("check")).get("field")
        if isinstance(f, str):
            out.add(f)
        when = r.get("when")
        for p in when if isinstance(when, list) else []:
            pf = _rec(p).get("field")
            if isinstance(pf, str):
                out.add(pf)
    return frozenset(out)


def _project_value(v: object) -> Projected:
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    return _NON_SCALAR


def _project(el: object, referenced: frozenset[str]) -> ProjectedElement:
    e = _rec(el)
    values: dict[str, Projected] = {}
    params = e.get("parameters")
    if isinstance(params, list) and referenced:
        for p in params:
            if not isinstance(p, dict):
                continue
            pid = p.get("parameterIdentity")
            if not isinstance(pid, str) or pid not in referenced or pid in values:
                continue
            values[pid] = _project_value(p["value"]) if "value" in p else _UNDEFINED
    return ProjectedElement(
        unique_id=e.get("uniqueId"),
        document_key=e.get("documentKey"),
        link_instance_path=e.get("linkInstancePath"),
        values=values,
    )


def _predicate_holds(p: Mapping[str, object], params: Mapping[str, Projected]) -> bool:
    field = p.get("field")
    if not isinstance(field, str) or field not in params:
        return False
    v = params[field]
    op = p.get("op")
    if op == "EQUALS":
        return isinstance(v, str) and v == p.get("value")
    if op == "IN":
        values = p.get("values")
        return isinstance(v, str) and isinstance(values, (list, tuple)) and v in values
    if op == "NOT_EMPTY":
        return not _is_empty(v)
    if op == "EMPTY":
        return _is_empty(v)
    return False


def _expected_of(rule: Mapping[str, object]) -> Expected:
    c = _rec(rule.get("check"))
    kind = c.get("kind")
    if kind == "ENUM":
        allowed = c.get("allowed")
        return {"kind": "ENUM", "allowed": list(allowed) if isinstance(allowed, list) else []}
    if kind == "PATTERN":
        pattern = c.get("pattern")
        return {"kind": "PATTERN", "pattern": pattern if isinstance(pattern, str) else ""}
    if kind == "UNIQUE":
        return {"kind": "UNIQUE"}
    return {"kind": "REQUIRED"}


def _unique_key(el: ProjectedElement, trimmed: str) -> str:
    link = el.link_instance_path
    return json.dumps(
        [el.document_key, None if link is None else link, trimmed],
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _actual(v: Projected) -> Actual:
    return None if isinstance(v, (_Undefined, _NonScalar)) else v


def evaluate_ruleset(
    ruleset: Mapping[str, object],
    snapshot_state: SnapshotState,
    fields: Iterable[str],
    coverage: object,
    elements: Iterable[Mapping[str, object]],
    checkpoint: Callable[[], None] | None = None,
) -> EvaluateResult:
    field_set = set(fields)
    raw_rules = ruleset.get("rules")
    rule_list: list[object] = raw_rules if isinstance(raw_rules, list) else []
    referenced = _referenced_fields(rule_list)

    prepared: list[ProjectedElement] = []
    for n, raw_el in enumerate(elements, 1):
        prepared.append(_project(raw_el, referenced))
        if checkpoint is not None and n % CHECKPOINT_EVERY == 0:
            checkpoint()

    rows: list[Row] = []
    summary: list[RuleSummary] = []

    for rule_index, rule in enumerate(rule_list):
        r = _rec(rule)
        errors, matcher = validate_rule_with_pattern(rule, rule_index)
        invalid = len(errors) > 0
        expected = _expected_of(r)
        check = _rec(r.get("check"))
        check_field = check.get("field")
        raw_when = r.get("when")
        when: list[Mapping[str, object]] = (
            [] if invalid or not isinstance(raw_when, list) else [_rec(p) for p in raw_when]
        )
        fields_read = [] if invalid else [check_field, *(p.get("field") for p in when)]
        field_missing = any(f not in field_set for f in fields_read)
        kind = check.get("kind")
        allowed = check.get("allowed")
        rule_start = len(rows)
        # (row index, unique id) per duplicate key, for this rule only.
        unique_index: dict[str, list[tuple[int, str]]] = {}

        for el in prepared:
            params = el.values
            present = isinstance(check_field, str) and check_field in params
            v: Projected = params[check_field] if isinstance(check_field, str) and present else None
            actual: Actual = _actual(v) if present else ABSENT

            def emit(
                status: Status,
                reason: str | None = None,
                *,
                _el: ProjectedElement = el,
                _actual_value: Actual = actual,
                _r: Mapping[str, object] = r,
                _expected: Expected = expected,
            ) -> None:
                out: Row = {
                    "rule_id": _r.get("ruleId"),
                    "rule_version": _r.get("version"),
                    "unique_id": _el.unique_id,
                    "document_key": _el.document_key,
                    "status": status,
                    "severity": _r.get("severity"),
                    "actual": _actual_value,
                    "expected": _expected,
                }
                if reason:
                    out["reason"] = reason
                rows.append(out)
                if checkpoint is not None and len(rows) % CHECKPOINT_EVERY == 0:
                    checkpoint()

            if invalid:
                emit("NOT_EVALUATED", "RULE_INVALID")
            elif field_missing:
                emit("NOT_EVALUATED", "FIELD_NOT_IN_SNAPSHOT")
            elif not all(_predicate_holds(p, params) for p in when):
                emit("NOT_APPLICABLE", "CONDITION_FALSE")
            elif not present:
                emit("NOT_APPLICABLE", "PARAMETER_ABSENT")
            elif kind == "REQUIRED":
                emit("FAIL" if (_is_empty(v) and not isinstance(v, _Undefined)) else "PASS")
            elif _is_empty(v) and not isinstance(v, _Undefined):
                emit("NOT_APPLICABLE", "EMPTY_VALUE")
            elif not isinstance(v, str):
                emit("NOT_EVALUATED", "UNSUPPORTED_VALUE_TYPE")
            elif _js_len(v) > MAX_VALUE_LENGTH:
                emit("NOT_EVALUATED", "VALUE_TOO_LONG")
            elif kind == "UNIQUE":
                key = _unique_key(el, v.strip("".join(_JS_WHITESPACE)))
                unique_index.setdefault(key, []).append((len(rows), str(el.unique_id)))
                emit("NOT_EVALUATED")
            elif kind == "ENUM":
                emit("PASS" if isinstance(allowed, list) and v in allowed else "FAIL")
            elif matcher is not None:
                emit("PASS" if matcher.test(v) else "FAIL")
            else:
                emit("NOT_EVALUATED", "RULE_INVALID")

        for group in unique_index.values():
            for i, (idx, _uid) in enumerate(group):
                prev = rows[idx]
                if len(group) > 1:
                    # Bounded traversal (as TS): stop once MAX_RELATED others are collected.
                    related: list[str] = []
                    for j, (_, other) in enumerate(group):
                        if j == i:
                            continue
                        related.append(other)
                        if len(related) >= MAX_RELATED:
                            break
                    rows[idx] = {**prev, "status": "FAIL", "related_unique_ids": related}
                elif snapshot_state != "COMPLETE":
                    rows[idx] = {**prev, "status": "NOT_EVALUATED", "reason": "PARTIAL_SCOPE"}
                else:
                    rows[idx] = {**prev, "status": "PASS"}

        counts: Counts = {"PASS": 0, "FAIL": 0, "NOT_APPLICABLE": 0, "NOT_EVALUATED": 0}
        for x in rows[rule_start:]:
            counts[x["status"]] += 1
        summary.append(
            {
                "rule_id": r.get("ruleId"),
                "rule_version": r.get("version"),
                "title": r.get("title"),
                "severity": r.get("severity"),
                "counts": counts,
            }
        )

    reasons = ["SNAPSHOT_PARTIAL"] if snapshot_state == "PARTIAL" else []
    evaluated = sum(1 for x in rows if x["status"] in ("PASS", "FAIL"))
    not_evaluated = sum(1 for x in rows if x["status"] == "NOT_EVALUATED")
    return EvaluateResult(
        rows=rows,
        summary=summary,
        run={"status": "PARTIAL" if reasons else "COMPLETE", "reasons": reasons},
        coverage={
            "elements": coverage,
            "rules": {
                "rules": len(rule_list),
                "evaluated_rows": evaluated,
                "not_evaluated_rows": not_evaluated,
            },
        },
    )

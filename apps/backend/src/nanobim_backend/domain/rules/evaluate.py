"""Pure ruleset evaluator (port of check-core ``evaluate.ts``).

Rulesets, elements and fields are JSON-shaped (camelCase keys, as stored/streamed); rows use
snake_case. No wall-clock budget: the caller passes ``checkpoint`` which is invoked at least
every ``CHECKPOINT_EVERY`` rows and may raise to abort (propagated; no partial result).
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any, Final, Literal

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
Row = dict[str, Any]


class _Absent:
    """Sentinel for ``actual`` when the parameter is not on the element."""

    def __repr__(self) -> str:
        return "ABSENT"


ABSENT: Final = _Absent()
_UNDEFINED: Final = object()  # parameter present without a ``value`` key


@dataclass(frozen=True)
class EvaluateResult:
    rows: list[Row]
    summary: list[dict[str, Any]]
    run: dict[str, Any]
    coverage: dict[str, Any]


def _is_empty(v: object) -> bool:
    return v is None or (isinstance(v, str) and v.strip("".join(_JS_WHITESPACE)) == "")


def _js_len(s: str) -> int:
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def _param_map(el: object) -> dict[str, object]:
    m: dict[str, object] = {}
    params = el.get("parameters") if isinstance(el, dict) else None
    if not isinstance(params, list):
        return m
    for p in params:
        if not isinstance(p, dict):
            continue
        pid = p.get("parameterIdentity")
        if not isinstance(pid, str) or pid in m:
            continue
        m[pid] = p.get("value", _UNDEFINED)
    return m


def _predicate_holds(p: Mapping[str, Any], params: dict[str, object]) -> bool:
    field = p.get("field")
    if not isinstance(field, str) or field not in params:
        return False
    v = params[field]
    op = p.get("op")
    if op == "EQUALS":
        return isinstance(v, str) and v == p.get("value")
    if op == "IN":
        return isinstance(v, str) and v in p.get("values", ())
    if op == "NOT_EMPTY":
        return not _is_empty(v)
    if op == "EMPTY":
        return _is_empty(v)
    return False


def _expected_of(rule: Mapping[str, Any]) -> dict[str, Any]:
    c = rule.get("check")
    c = c if isinstance(c, dict) else {}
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


def _unique_key(el: Mapping[str, Any], trimmed: str) -> str:
    link = el.get("linkInstancePath")
    return json.dumps(
        [el.get("documentKey"), None if link is None else link, trimmed],
        ensure_ascii=False,
        separators=(",", ":"),
    )


def evaluate_ruleset(
    ruleset: Mapping[str, Any],
    snapshot_state: Literal["COMPLETE", "PARTIAL"],
    fields: Iterable[str],
    coverage: object,
    elements: Iterable[Mapping[str, Any]],
    checkpoint: Callable[[], None] | None = None,
) -> EvaluateResult:
    field_set = set(fields)
    prepared = [(el, _param_map(el)) for el in elements]
    rows: list[Row] = []
    summary: list[dict[str, Any]] = []
    rules = ruleset.get("rules")
    rule_list: list[Any] = rules if isinstance(rules, list) else []
    unique_index: dict[str, list[tuple[int, str]]] = {}

    for rule_index, rule in enumerate(rule_list):
        r: Mapping[str, Any] = rule if isinstance(rule, dict) else {}
        errors, matcher = validate_rule_with_pattern(rule, rule_index)
        invalid = len(errors) > 0
        expected = _expected_of(r)
        raw_check = r.get("check")
        check: Mapping[str, Any] = raw_check if isinstance(raw_check, dict) else {}
        check_field = check.get("field")
        when: list[Mapping[str, Any]] = [] if invalid else (r.get("when") or [])
        fields_read = [check_field, *(p.get("field") for p in when)] if not invalid else []
        field_missing = any(f not in field_set for f in fields_read)
        rule_start = len(rows)
        unique_index = {}

        for el, params in prepared:
            base: Row = {
                "rule_id": r.get("ruleId"),
                "rule_version": r.get("version"),
                "unique_id": el.get("uniqueId"),
                "document_key": el.get("documentKey"),
                "severity": r.get("severity"),
                "expected": expected,
            }
            present = isinstance(check_field, str) and check_field in params
            actual: Any = ABSENT
            if present:
                actual = params[check_field]  # type: ignore[index]
                if actual is _UNDEFINED:
                    actual = None

            def row(
                status: Status, reason: str | None = None, *, _b: Row = base, _a: Any = actual
            ) -> None:
                rows.append(
                    {**_b, "status": status, "actual": _a, **({"reason": reason} if reason else {})}
                )
                if checkpoint is not None and len(rows) % CHECKPOINT_EVERY == 0:
                    checkpoint()

            if invalid:
                row("NOT_EVALUATED", "RULE_INVALID")
                continue
            if field_missing:
                row("NOT_EVALUATED", "FIELD_NOT_IN_SNAPSHOT")
                continue
            if not all(_predicate_holds(p, params) for p in when):
                row("NOT_APPLICABLE", "CONDITION_FALSE")
                continue
            if not present:
                row("NOT_APPLICABLE", "PARAMETER_ABSENT")
                continue
            v = params[check_field]  # type: ignore[index]
            kind = check.get("kind")
            if kind == "REQUIRED":
                row("FAIL" if (_is_empty(v) and v is not _UNDEFINED) else "PASS")
            elif _is_empty(v) and v is not _UNDEFINED:
                row("NOT_APPLICABLE", "EMPTY_VALUE")
            elif not isinstance(v, str):
                row("NOT_EVALUATED", "UNSUPPORTED_VALUE_TYPE")
            elif _js_len(v) > MAX_VALUE_LENGTH:
                row("NOT_EVALUATED", "VALUE_TOO_LONG")
            elif kind == "UNIQUE":
                unique_index.setdefault(
                    _unique_key(el, v.strip("".join(_JS_WHITESPACE))), []
                ).append((len(rows), str(el.get("uniqueId"))))
                row("NOT_EVALUATED")
            elif kind == "ENUM":
                row("PASS" if v in check.get("allowed", ()) else "FAIL")
            elif matcher is not None:
                row("PASS" if matcher.test(v) else "FAIL")
            else:
                row("NOT_EVALUATED", "RULE_INVALID")

        for group in unique_index.values():
            for i, (idx, _uid) in enumerate(group):
                prev = rows[idx]
                if len(group) > 1:
                    related = [u for j, (_, u) in enumerate(group) if j != i][:MAX_RELATED]
                    rows[idx] = {**prev, "status": "FAIL", "related_unique_ids": related}
                elif snapshot_state != "COMPLETE":
                    rows[idx] = {**prev, "status": "NOT_EVALUATED", "reason": "PARTIAL_SCOPE"}
                else:
                    rows[idx] = {**prev, "status": "PASS"}
        unique_index = {}

        counts = dict.fromkeys(STATUSES, 0)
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

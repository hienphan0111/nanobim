"""Row to stored finding mapping."""

from __future__ import annotations

import hashlib
import uuid
from typing import Any

import pytest

from nanobim_backend.domain.rules.evaluate import ABSENT, Expected, Row, evaluate_ruleset
from nanobim_backend.domain.rules.findings import finding_fingerprint, map_findings

RUN = uuid.UUID("00000000-0000-4000-8000-000000000001")
RVID = {("r", 1): "00000000-0000-4000-8000-0000000000a1"}


def row(
    status: Any,
    uid: str = "e",
    expected: Expected | None = None,
    actual: Any = "v",
    reason: str | None = None,
) -> Row:
    out: Row = {
        "rule_id": "r",
        "rule_version": 1,
        "unique_id": uid,
        "document_key": "d",
        "status": status,
        "severity": "HIGH",
        "actual": actual,
        "expected": expected or {"kind": "REQUIRED"},
    }
    if reason:
        out["reason"] = reason
    return out


def test_only_fail_and_not_evaluated_stored_with_row_ordinals() -> None:
    rows = [
        row("PASS", "a"),
        row("FAIL", "b"),
        row("NOT_APPLICABLE", "c"),
        row("NOT_EVALUATED", "d", reason="PARTIAL_SCOPE"),
    ]
    out = map_findings(rows, RUN, RVID)
    assert [(f["element_unique_id"], f["ordinal"]) for f in out] == [("b", 1), ("d", 3)]
    assert out[1]["reason"] == "PARTIAL_SCOPE"


def test_expected_strings() -> None:
    def exp(e: Expected) -> str:
        return str(map_findings([row("FAIL", expected=e)], RUN, RVID)[0]["expected"])

    assert exp({"kind": "REQUIRED"}) == "REQUIRED"
    assert exp({"kind": "UNIQUE"}) == "UNIQUE"
    assert exp({"kind": "ENUM", "allowed": ["c", "a", "b"]}) == "ENUM: c, a, b"
    assert exp({"kind": "PATTERN", "pattern": "[A-Z]+"}) == "PATTERN: [A-Z]+"


def test_actual_none_when_absent_and_ids_deterministic() -> None:
    a = map_findings([row("NOT_EVALUATED", actual=ABSENT)], RUN, RVID)[0]
    b = map_findings([row("NOT_EVALUATED", actual=ABSENT)], RUN, RVID)[0]
    assert a["actual"] is None
    assert a["id"] == b["id"] == uuid.uuid5(RUN, f"{RVID['r', 1]}:d:e")
    assert map_findings([row("FAIL", actual=3)], RUN, RVID)[0]["actual"] == 3


def test_evaluator_rule_invalid_row_maps_without_raising() -> None:
    ruleset = {
        "rules": [
            {
                "ruleId": "r",
                "version": 1,
                "title": "t",
                "message": "m",
                "severity": "LOW",
                "check": {"kind": "ENUM", "field": "builtin:A", "allowed": ["a", 1]},
            }
        ]
    }
    el = {"uniqueId": "e", "documentKey": "d", "parameters": []}
    res = evaluate_ruleset(ruleset, "COMPLETE", ["builtin:A"], None, [el])
    assert res.rows[0]["reason"] == "RULE_INVALID"
    out = map_findings(res.rows, RUN, RVID)
    assert out[0]["status"] == "NOT_EVALUATED"
    assert out[0]["expected"] == "ENUM: a, 1"
    assert out[0]["actual"] is None


BINDING = uuid.UUID("00000000-0000-4000-8000-0000000000b1")
PINNED = hashlib.sha256(f"mark-bat-buoc\x1f2\x1f{BINDING}\x1fK1\x1fel-1".encode()).hexdigest()


def test_fingerprint_pinned_value_and_shape() -> None:
    got = finding_fingerprint("mark-bat-buoc", 2, BINDING, "K1", "el-1")
    assert got == PINNED
    assert got == "33ca4f1b1122184b158a5b970c6edb21e6c271e23c4b64b76998c5d23b81eb39"


def test_fingerprint_changes_with_each_input() -> None:
    base = ("r", 1, BINDING, "K1", "e")
    seen = {finding_fingerprint(*base)}
    variants = [
        ("r2", 1, BINDING, "K1", "e"),
        ("r", 2, BINDING, "K1", "e"),
        ("r", 1, uuid.UUID(int=7), "K1", "e"),
        ("r", 1, BINDING, "K2", "e"),
        ("r", 1, BINDING, "K1", "e2"),
    ]
    for v in variants:
        seen.add(finding_fingerprint(*v))
    assert len(seen) == 6


def test_fingerprint_none_document_key_is_empty_string() -> None:
    assert finding_fingerprint("r", 1, BINDING, None, "e") == finding_fingerprint(
        "r", 1, BINDING, "", "e"
    )


def test_fingerprint_rejects_separator_so_boundaries_cannot_collide() -> None:
    # "a\x1fb","c" would otherwise equal "a","b\x1fc"; Revit unique ids never hold \x1f.
    with pytest.raises(ValueError):
        finding_fingerprint("a\x1fb", 1, BINDING, "K", "c")
    with pytest.raises(ValueError):
        finding_fingerprint("a", 1, BINDING, "b\x1fc", "c")
    with pytest.raises(ValueError):
        finding_fingerprint("a", 1, BINDING, "K", "x\x1fy")
    assert finding_fingerprint("ab", 1, BINDING, "", "c") != finding_fingerprint(
        "a", 1, BINDING, "b", "c"
    )

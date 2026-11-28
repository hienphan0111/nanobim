"""Row to stored finding mapping."""

from __future__ import annotations

import uuid
from typing import Any

from nanobim_backend.domain.rules.evaluate import ABSENT
from nanobim_backend.domain.rules.findings import map_findings

RUN = uuid.UUID("00000000-0000-4000-8000-000000000001")
RVID = {("r", 1): "00000000-0000-4000-8000-0000000000a1"}


def row(
    status: str, uid: str = "e", expected: Any = None, actual: Any = "v", **kw: Any
) -> dict[str, Any]:
    return {
        "rule_id": "r",
        "rule_version": 1,
        "unique_id": uid,
        "document_key": "d",
        "status": status,
        "severity": "HIGH",
        "actual": actual,
        "expected": expected or {"kind": "REQUIRED"},
        **kw,
    }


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
    def exp(e: dict[str, Any]) -> str:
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

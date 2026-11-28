"""Pure mapping of engine rows to stored findings (only FAIL / NOT_EVALUATED are stored)."""

from __future__ import annotations

import uuid
from collections.abc import Iterable, Mapping
from typing import Any

from nanobim_backend.domain.rules.evaluate import ABSENT

STORED_STATUSES = frozenset({"FAIL", "NOT_EVALUATED"})


def expected_display(expected: Mapping[str, Any]) -> str:
    kind = expected["kind"]
    if kind == "ENUM":
        return "ENUM: " + ", ".join(expected.get("allowed", ()))
    if kind == "PATTERN":
        return f"PATTERN: {expected.get('pattern', '')}"
    return str(kind)


def finding_id(
    run_id: uuid.UUID, rule_version_id: str, document_key: str, unique_id: str
) -> uuid.UUID:
    return uuid.uuid5(run_id, f"{rule_version_id}:{document_key}:{unique_id}")


def _scalar(actual: object) -> str | int | float | bool | None:
    if actual is ABSENT or isinstance(actual, (dict, list)):
        return None
    return actual  # type: ignore[return-value]


def map_findings(
    rows: Iterable[Mapping[str, Any]],
    run_id: uuid.UUID,
    rule_version_ids: Mapping[tuple[str, int], str],
) -> list[dict[str, Any]]:
    """Map rows to findings; ``ordinal`` is the engine row index (PASS/NA rows keep the gap)."""
    out: list[dict[str, Any]] = []
    for ordinal, row in enumerate(rows):
        if row["status"] not in STORED_STATUSES:
            continue
        rvid = rule_version_ids[(row["rule_id"], row["rule_version"])]
        out.append(
            {
                "id": finding_id(run_id, rvid, row["document_key"], row["unique_id"]),
                "run_id": run_id,
                "rule_version_id": rvid,
                "rule_id": row["rule_id"],
                "rule_version": row["rule_version"],
                "status": row["status"],
                "severity": row["severity"],
                "element_unique_id": row["unique_id"],
                "document_key": row["document_key"],
                "actual": _scalar(row["actual"]),
                "expected": expected_display(row["expected"]),
                "reason": row.get("reason"),
                "related_unique_ids": list(row.get("related_unique_ids") or []),
                "ordinal": ordinal,
            }
        )
    return out

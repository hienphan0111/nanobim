"""Pure mapping of engine rows to stored findings (only FAIL / NOT_EVALUATED are stored)."""

from __future__ import annotations

import hashlib
import uuid
from collections.abc import Iterable, Mapping
from typing import Literal, TypedDict

from nanobim_backend.domain.rules.evaluate import Absent, Actual, Expected, Row, Scalar


def expected_display(expected: Expected) -> str:
    """Display string; tolerant of RULE_INVALID rows (non-string ENUM members, missing keys)."""
    kind = expected["kind"]
    if kind == "ENUM":
        return "ENUM: " + ", ".join(str(a) for a in expected.get("allowed", ()))
    if kind == "PATTERN":
        return f"PATTERN: {expected.get('pattern', '')}"
    return str(kind)


def finding_id(
    run_id: uuid.UUID, rule_version_id: str, document_key: str, unique_id: str
) -> uuid.UUID:
    return uuid.uuid5(run_id, f"{rule_version_id}:{document_key}:{unique_id}")


_SEP = "\x1f"


def finding_fingerprint(
    rule_id: str,
    rule_version: int,
    binding_id: uuid.UUID,
    document_key: str | None,
    element_unique_id: str,
) -> str:
    """Lowercase sha256 hex of the five fields joined by the ASCII unit separator.

    The source is the binding (not the snapshot), so rescans of new snapshots match, and a new
    rule version yields a new fingerprint. The separator (U+001F) cannot occur in Revit unique
    ids, document keys or rule ids; a string field containing it is rejected so field
    boundaries stay unambiguous. Migration 0033 backfills with the same expression.
    """
    fields = (rule_id, document_key or "", element_unique_id)
    if any(_SEP in f for f in fields):
        raise ValueError("fingerprint fields must not contain the unit separator")
    joined = _SEP.join(
        (rule_id, str(rule_version), str(binding_id), document_key or "", element_unique_id)
    )
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()


def _scalar(actual: Actual) -> Scalar:
    return None if isinstance(actual, Absent) else actual


class Finding(TypedDict):
    id: uuid.UUID
    run_id: uuid.UUID
    rule_version_id: str
    rule_id: str
    rule_version: int
    status: Literal["FAIL", "NOT_EVALUATED"]
    severity: str
    element_unique_id: str
    document_key: str
    actual: Scalar
    expected: str
    reason: str | None
    related_unique_ids: list[str]
    ordinal: int


def map_findings(
    rows: Iterable[Row],
    run_id: uuid.UUID,
    rule_version_ids: Mapping[tuple[str, int], str],
) -> list[Finding]:
    """Map rows to findings; ``ordinal`` is the engine row index (PASS/NA rows keep the gap)."""
    out: list[Finding] = []
    for ordinal, row in enumerate(rows):
        status = row["status"]
        if status != "FAIL" and status != "NOT_EVALUATED":
            continue
        rule_id = str(row["rule_id"])
        rule_version = int(str(row["rule_version"]))
        document_key = str(row["document_key"])
        unique_id = str(row["unique_id"])
        rvid = rule_version_ids[(rule_id, rule_version)]
        out.append(
            {
                "id": finding_id(run_id, rvid, document_key, unique_id),
                "run_id": run_id,
                "rule_version_id": rvid,
                "rule_id": rule_id,
                "rule_version": rule_version,
                "status": status,
                "severity": str(row["severity"]),
                "element_unique_id": unique_id,
                "document_key": document_key,
                "actual": _scalar(row["actual"]),
                "expected": expected_display(row["expected"]),
                "reason": row.get("reason"),
                "related_unique_ids": list(row.get("related_unique_ids", ())),
                "ordinal": ordinal,
            }
        )
    return out

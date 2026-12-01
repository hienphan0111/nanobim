"""Pure CSV writer for the issue export (UTF-8 BOM, CRLF, RFC 4180, formula-injection guard)."""

from __future__ import annotations

import re
from collections.abc import Iterable
from datetime import datetime
from zoneinfo import ZoneInfo

from nanobim_backend.app.ports import IssueExportRow

BOM = "﻿"
COLUMNS = (
    "code",
    "id",
    "title",
    "status",
    "severity",
    "assigneeId",
    "assigneeName",
    "dueDate",
    "overdue",
    "sourceKind",
    "createdAt",
    "updatedAt",
)
_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
_NEEDS_QUOTES = (",", '"', "\r", "\n")


def guard_cell(value: str) -> str:
    """Prefix a cell a spreadsheet could read as a formula with ``'``."""
    return "'" + value if value.startswith(_FORMULA_PREFIXES) else value


def quote_cell(value: str) -> str:
    if any(ch in value for ch in _NEEDS_QUOTES):
        return '"' + value.replace('"', '""') + '"'
    return value


def _timestamp(value: datetime, tz: ZoneInfo) -> str:
    return value.astimezone(tz).isoformat(timespec="microseconds")


def _cells(row: IssueExportRow, tz: ZoneInfo) -> list[str]:
    issue = row.issue
    return [
        f"ISS-{issue.number}",
        str(issue.id),
        issue.title,
        issue.status,
        issue.severity,
        str(issue.assignee_id),
        row.assignee_name,
        "" if issue.due_date is None else issue.due_date.isoformat(),
        "true" if row.overdue else "false",
        issue.source_kind,
        _timestamp(issue.created_at, tz),
        _timestamp(issue.updated_at, tz),
    ]


def render_issues_csv(rows: Iterable[IssueExportRow], tz: ZoneInfo) -> bytes:
    lines = [",".join(COLUMNS)]
    lines.extend(",".join(quote_cell(guard_cell(c)) for c in _cells(r, tz)) for r in rows)
    return (BOM + "".join(line + "\r\n" for line in lines)).encode("utf-8")


def export_filename(project_code: str, today: datetime) -> str:
    """``issues-<code>-<yyyymmdd>.csv`` with the code reduced to ``[A-Za-z0-9_-]``."""
    code = re.sub(r"[^A-Za-z0-9_-]", "_", project_code) or "project"
    return f"issues-{code}-{today:%Y%m%d}.csv"

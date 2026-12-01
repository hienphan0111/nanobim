"""The pure CSV writer."""

from __future__ import annotations

import csv
import io
import uuid
from datetime import UTC, date, datetime
from zoneinfo import ZoneInfo

import pytest

from nanobim_backend.app.issue_csv import (
    COLUMNS,
    export_filename,
    guard_cell,
    render_issues_csv,
)
from nanobim_backend.app.ports import IssueExportRow, IssueRow

AT = datetime(2026, 11, 29, 17, 30, tzinfo=UTC)


def row(title: str = "t", name: str = "An", due: date | None = None) -> IssueExportRow:
    issue = IssueRow(
        id=uuid.uuid4(),
        project_id=uuid.uuid4(),
        revision=1,
        status="OPEN",
        title=title,
        description="secret",
        severity="HIGH",
        assignee_id=uuid.uuid4(),
        created_by=None,
        due_date=due,
        source_kind="GENERAL",
        source_snapshot_id=None,
        source_binding_id=None,
        source_document_revision_id=None,
        source_page_index=None,
        viewpoint_id=None,
        finding_id=None,
        number=1,
        created_at=AT,
        updated_at=AT,
    )
    return IssueExportRow(issue, name, True)


def parse(body: bytes) -> list[list[str]]:
    return list(csv.reader(io.StringIO(body.decode("utf-8-sig"), newline="")))


def test_bom_crlf_header_and_timezone_offset() -> None:
    body = render_issues_csv([row(due=date(2026, 11, 1))], ZoneInfo("Asia/Ho_Chi_Minh"))
    assert body.startswith(b"\xef\xbb\xbf")
    text = body.decode("utf-8")
    assert text.count("\r\n") == 2 and text.replace("\r\n", "").count("\n") == 0
    header, data = parse(body)
    assert tuple(header) == COLUMNS
    assert COLUMNS[0] == "code" and data[0] == "ISS-1"
    assert data[7] == "2026-11-01" and data[8] == "true"
    assert data[10] == "2026-11-30T00:30:00.000000+07:00"
    assert "secret" not in text


def test_quoting_round_trips() -> None:
    title = 'He said "hi", ok\r\nnext'
    assert parse(render_issues_csv([row(title)], ZoneInfo("UTC")))[1][2] == title


@pytest.mark.parametrize("lead", ["=", "+", "-", "@", "\t", "\r"])
def test_formula_guard(lead: str) -> None:
    cell = lead + "HYPERLINK(1)"
    assert guard_cell(cell) == "'" + cell
    assert parse(render_issues_csv([row(cell)], ZoneInfo("UTC")))[1][2] == "'" + cell


def test_plain_cells_untouched_and_empty_dates() -> None:
    data = parse(render_issues_csv([row("Plain")], ZoneInfo("UTC")))[1]
    assert data[2] == "Plain" and data[7] == ""


@pytest.mark.parametrize(
    ("code", "expected"),
    [("PRJ-1_a", "PRJ-1_a"), ('A/B "x"', "A_B__x_"), ("", "project")],
)
def test_filename(code: str, expected: str) -> None:
    assert export_filename(code, AT) == f"issues-{expected}-20261129.csv"

"""The shared issue WHERE builder."""

import uuid
from datetime import UTC, datetime

from nanobim_backend.app.ports import IssueFilters
from nanobim_backend.infra.issue_predicates import awaiting_my_review, build_where

NOW = datetime(2026, 11, 29, tzinfo=UTC)
CALLER = uuid.uuid4()


def test_no_filters_means_no_where() -> None:
    assert build_where(IssueFilters(), NOW, CALLER, True) == ("", {})


def test_awaiting_review_requires_verify() -> None:
    assert awaiting_my_review(CALLER, False) == ("FALSE", {})
    sql, params = awaiting_my_review(CALLER, True)
    assert "IS DISTINCT FROM :caller" in sql
    assert params == {"caller": CALLER}


def test_filters_are_anded_with_their_params() -> None:
    creator = uuid.uuid4()
    sql, params = build_where(
        IssueFilters(q="a_b", status="OPEN", created_by=creator, awaiting_my_review=True),
        NOW,
        CALLER,
        True,
    )
    assert sql.startswith(" AND i.title")
    assert params["q"] == "%a\\_b%"
    assert params["created_by"] == creator
    assert params["caller"] == CALLER

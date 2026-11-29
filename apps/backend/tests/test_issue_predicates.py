"""The shared issue WHERE builder."""

import uuid
from collections.abc import Sequence
from datetime import UTC, datetime

import pytest
from sqlalchemy import Engine, text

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


@pytest.mark.parametrize("can_verify", [True, False])
def test_awaiting_review_includes_unassigned_pending_issues(
    db_engine: Engine, can_verify: bool
) -> None:
    # The current issues table requires an assignee; VALUES exercises the shared SQL's
    # null semantics without changing that schema just to test the maintainer decision.
    sql, params = awaiting_my_review(CALLER, can_verify)
    with db_engine.connect() as conn:
        rows: Sequence[int] = (
            conn.execute(
                text(
                    "SELECT i.id FROM (VALUES "
                    "(1, 'RESOLVED_PENDING_CHECK', CAST(NULL AS uuid)), "
                    "(2, 'RESOLVED_PENDING_CHECK', CAST(:self AS uuid)), "
                    "(3, 'RESOLVED_PENDING_CHECK', CAST(:other AS uuid)), "
                    "(4, 'OPEN', CAST(NULL AS uuid))"
                    f") AS i(id, status, assignee_id) WHERE {sql} ORDER BY i.id"
                ),
                {**params, "self": CALLER, "other": uuid.UUID(int=1)},
            )
            .scalars()
            .all()
        )
    assert rows == ([1, 3] if can_verify else [])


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

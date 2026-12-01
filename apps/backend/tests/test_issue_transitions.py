"""Table-driven checks of the server-side issue transition rules."""

from __future__ import annotations

import json
from typing import Any
from uuid import uuid4

import pytest

from nanobim_backend.app.contracts import default_contracts_dir
from nanobim_backend.domain.capabilities import ISSUE_MANAGE, ISSUE_VERIFY, MEMBER_WRITE
from nanobim_backend.domain.issues import (
    ISSUE_STATUSES,
    TRANSITION_ACTIONS,
    TRANSITIONS,
    CapabilityDenied,
    DualControlViolation,
    IllegalTransition,
    TransitionDecision,
    TransitionInvalid,
    decide_transition,
)

ASSIGNEE = uuid4()
OTHER = uuid4()
NEW = uuid4()
ALL_CAPS = frozenset({MEMBER_WRITE, ISSUE_MANAGE, ISSUE_VERIFY})
ACTOR_FOR = {"START": ASSIGNEE, "SUBMIT": ASSIGNEE}


def call(status: str, action: str, **over: Any) -> TransitionDecision:
    args: dict[str, Any] = {
        "status": status,
        "action": action,
        "actor_id": ACTOR_FOR.get(action, OTHER),
        "actor_capabilities": ALL_CAPS,
        "assignee_id": ASSIGNEE,
        "new_assignee_id": NEW if action == "REASSIGN" else None,
        "new_assignee_eligible": True,
        "note": "ok",
        "evidence_revision_ids": [uuid4()],
        "repair_revision_id": None,
    }
    args.update(over)
    return decide_transition(**args)


PAIRS = [(s, a) for s in ISSUE_STATUSES for a in TRANSITION_ACTIONS]


@pytest.mark.parametrize(("status", "action"), PAIRS)
def test_every_pair(status: str, action: str) -> None:
    froms, to = TRANSITIONS[action]
    if status in froms:
        assert call(status, action).to_status == to
    else:
        with pytest.raises(IllegalTransition):
            call(status, action)


def test_table_is_immutable_and_complete() -> None:
    assert set(TRANSITIONS) == set(TRANSITION_ACTIONS)
    with pytest.raises(TypeError):
        TRANSITIONS["X"] = (frozenset(), "OPEN")  # type: ignore[index]  # asserting mutation is rejected


def test_enums_match_contracts() -> None:
    schemas = default_contracts_dir() / "schemas"
    issue = json.loads((schemas / "issue.json").read_text(encoding="utf-8"))
    transition = json.loads((schemas / "issue-transition.json").read_text(encoding="utf-8"))
    assert list(ISSUE_STATUSES) == issue["properties"]["status"]["enum"]
    assert list(TRANSITION_ACTIONS) == transition["properties"]["action"]["enum"]


def test_illegal_wins_over_capability() -> None:
    with pytest.raises(IllegalTransition):
        call("CLOSED", "REASSIGN", actor_capabilities=frozenset())


@pytest.mark.parametrize("action", ["START", "SUBMIT"])
def test_start_submit_need_assignee_and_member_write(action: str) -> None:
    status = "TRIAGED" if action == "START" else "IN_PROGRESS"
    with pytest.raises(CapabilityDenied):
        call(status, action, actor_id=OTHER)
    with pytest.raises(CapabilityDenied):
        call(status, action, actor_capabilities=frozenset({ISSUE_MANAGE}))


@pytest.mark.parametrize(
    ("status", "action"),
    [("RESOLVED_PENDING_CHECK", "VERIFY_CLOSE"), ("CLOSED", "REOPEN")],
)
def test_dual_control(status: str, action: str) -> None:
    with pytest.raises(DualControlViolation):
        call(status, action, actor_id=ASSIGNEE)
    with pytest.raises(CapabilityDenied):
        call(status, action, actor_capabilities=frozenset())
    assert call(status, action).to_status == TRANSITIONS[action][1]


@pytest.mark.parametrize("action", ["TRIAGE", "REASSIGN"])
def test_manage_required(action: str) -> None:
    with pytest.raises(CapabilityDenied):
        call("OPEN", action, actor_capabilities=frozenset({MEMBER_WRITE}))


def test_reassign_validation() -> None:
    cases: list[tuple[dict[str, Any], str]] = [
        ({"new_assignee_id": ASSIGNEE}, "newAssigneeId"),
        ({"new_assignee_id": None}, "newAssigneeId"),
        ({"new_assignee_eligible": False}, "newAssigneeId"),
        ({"note": "  \n"}, "note"),
    ]
    for over, field in cases:
        with pytest.raises(TransitionInvalid) as exc:
            call("OPEN", "REASSIGN", **over)
        assert exc.value.field == field
    assert call("OPEN", "REASSIGN").new_assignee_id == NEW


def test_submit_validation() -> None:
    with pytest.raises(TransitionInvalid) as exc:
        call("IN_PROGRESS", "SUBMIT", note=" ")
    assert exc.value.field == "note"
    with pytest.raises(TransitionInvalid) as exc:
        call("IN_PROGRESS", "SUBMIT", evidence_revision_ids=[])
    assert exc.value.field == "evidenceRevisionIds"
    assert (
        call(
            "IN_PROGRESS", "SUBMIT", evidence_revision_ids=[], repair_revision_id=uuid4()
        ).to_status
        == "RESOLVED_PENDING_CHECK"
    )


def test_verify_and_reopen_need_note() -> None:
    with pytest.raises(TransitionInvalid):
        call("RESOLVED_PENDING_CHECK", "VERIFY_CLOSE", note="")
    with pytest.raises(TransitionInvalid):
        call("CLOSED", "REOPEN", note=" ")


def test_triage_and_start_note_optional_and_triage_assignee() -> None:
    assert call("OPEN", "TRIAGE", note="").new_assignee_id is None
    assert call("TRIAGED", "START", note="").to_status == "IN_PROGRESS"
    assert call("OPEN", "TRIAGE", new_assignee_id=NEW).new_assignee_id == NEW
    with pytest.raises(TransitionInvalid):
        call("OPEN", "TRIAGE", new_assignee_id=NEW, new_assignee_eligible=False)


def test_verify_close_needs_evidence_or_repair() -> None:
    with pytest.raises(TransitionInvalid) as exc:
        call("RESOLVED_PENDING_CHECK", "VERIFY_CLOSE", evidence_revision_ids=[])
    assert exc.value.field == "evidenceRevisionIds"
    repaired = call(
        "RESOLVED_PENDING_CHECK",
        "VERIFY_CLOSE",
        evidence_revision_ids=[],
        repair_revision_id=uuid4(),
    )
    assert repaired.to_status == "CLOSED"
    assert call("RESOLVED_PENDING_CHECK", "VERIFY_CLOSE").to_status == "CLOSED"

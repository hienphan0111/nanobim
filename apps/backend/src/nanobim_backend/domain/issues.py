"""Server-side issue lifecycle authority (PRD chapter 08): transition table and actor rules."""

from __future__ import annotations

from collections.abc import Collection, Sequence
from dataclasses import dataclass
from types import MappingProxyType
from typing import Final
from uuid import UUID

from nanobim_backend.domain.capabilities import ISSUE_MANAGE, ISSUE_VERIFY, MEMBER_WRITE

# Mirrors the issue.json status enum and the issue-transition.json action enum.
ISSUE_STATUSES: Final = (
    "OPEN",
    "TRIAGED",
    "IN_PROGRESS",
    "RESOLVED_PENDING_CHECK",
    "CLOSED",
    "REOPENED",
)
TRANSITION_ACTIONS: Final = (
    "TRIAGE",
    "START",
    "SUBMIT",
    "VERIFY_CLOSE",
    "REOPEN",
    "REASSIGN",
)

# action -> (allowed from-statuses, to-status). CLOSED never allows REASSIGN.
TRANSITIONS: Final = MappingProxyType(
    {
        "TRIAGE": (frozenset({"OPEN"}), "TRIAGED"),
        "START": (frozenset({"TRIAGED", "REOPENED"}), "IN_PROGRESS"),
        "SUBMIT": (frozenset({"IN_PROGRESS"}), "RESOLVED_PENDING_CHECK"),
        "VERIFY_CLOSE": (frozenset({"RESOLVED_PENDING_CHECK"}), "CLOSED"),
        "REOPEN": (frozenset({"RESOLVED_PENDING_CHECK", "CLOSED"}), "REOPENED"),
        "REASSIGN": (
            frozenset({"OPEN", "TRIAGED", "IN_PROGRESS", "REOPENED", "RESOLVED_PENDING_CHECK"}),
            "TRIAGED",
        ),
    }
)

_NOTE_REQUIRED = frozenset({"SUBMIT", "VERIFY_CLOSE", "REOPEN", "REASSIGN"})


class IssueTransitionError(Exception):
    """Base class of every typed refusal; the app layer maps subclasses to HTTP."""


class IllegalTransition(IssueTransitionError):
    """The action is not allowed from the current status (409)."""


class CapabilityDenied(IssueTransitionError):
    """Missing capability, or the actor is not the assignee for START/SUBMIT (403)."""


class DualControlViolation(IssueTransitionError):
    """The current assignee tried to VERIFY_CLOSE or REOPEN (403 FORBIDDEN)."""


class TransitionInvalid(IssueTransitionError):
    """A field failed validation (422)."""

    def __init__(self, field: str, code: str) -> None:
        super().__init__(f"{field}: {code}")
        self.field = field
        self.code = code


def is_legal_from(action: str, status: str) -> bool:
    """Whether the transition table allows ``action`` from ``status`` (shared with the guard)."""
    rule = TRANSITIONS.get(action)
    return rule is not None and status in rule[0]


def authority_denial(
    action: str, capabilities: Collection[str], caller_is_assignee: bool
) -> IssueTransitionError | None:
    """The refusal for a caller lacking authority over ``action``, or None when permitted."""
    if action in ("START", "SUBMIT"):
        if MEMBER_WRITE not in capabilities or not caller_is_assignee:
            return CapabilityDenied(f"{action} requires the assignee with {MEMBER_WRITE}")
    elif action in ("VERIFY_CLOSE", "REOPEN"):
        if ISSUE_VERIFY not in capabilities:
            return CapabilityDenied(f"{action} requires {ISSUE_VERIFY}")
        if caller_is_assignee:
            return DualControlViolation(f"{action} must be done by someone other than the assignee")
    elif ISSUE_MANAGE not in capabilities:
        return CapabilityDenied(f"{action} requires {ISSUE_MANAGE}")
    return None


def allowed_actions(
    status: str,
    capabilities: Collection[str],
    caller_is_assignee: bool,
    project_archived: bool,
) -> tuple[str, ...]:
    """Actions the caller may take now; legality and authority only, no field validation."""
    if project_archived:
        return ()
    return tuple(
        action
        for action in TRANSITION_ACTIONS
        if is_legal_from(action, status)
        and authority_denial(action, capabilities, caller_is_assignee) is None
    )


@dataclass(frozen=True, slots=True)
class TransitionDecision:
    to_status: str
    new_assignee_id: UUID | None = None


def decide_transition(
    *,
    status: str,
    action: str,
    actor_id: UUID,
    actor_capabilities: Collection[str],
    assignee_id: UUID | None,
    new_assignee_id: UUID | None,
    new_assignee_eligible: bool,
    note: str,
    evidence_revision_ids: Sequence[UUID],
    repair_revision_id: UUID | None,
) -> TransitionDecision:
    """Decide a transition; order is legality (409), authority (403), then fields (422)."""
    if not is_legal_from(action, status):
        raise IllegalTransition(f"{action} is not allowed from {status}")
    to_status = TRANSITIONS[action][1]
    denial = authority_denial(action, actor_capabilities, actor_id == assignee_id)
    if denial is not None:
        raise denial

    if action in _NOTE_REQUIRED and not note.strip():
        raise TransitionInvalid("note", "required")
    if (
        action in ("SUBMIT", "VERIFY_CLOSE")
        and not evidence_revision_ids
        and (repair_revision_id is None)
    ):
        raise TransitionInvalid("evidenceRevisionIds", "required")

    if action == "REASSIGN":
        if new_assignee_id is None:
            raise TransitionInvalid("newAssigneeId", "required")
        if new_assignee_id == assignee_id:
            raise TransitionInvalid("newAssigneeId", "unchanged")
    if new_assignee_id is not None and action in ("TRIAGE", "REASSIGN"):
        if not new_assignee_eligible:
            raise TransitionInvalid("newAssigneeId", "ineligible")
        return TransitionDecision(to_status, new_assignee_id)
    return TransitionDecision(to_status)

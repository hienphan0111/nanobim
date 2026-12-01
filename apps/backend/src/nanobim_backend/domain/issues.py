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


def allowed_actions(
    *,
    status: str,
    actor_id: UUID,
    actor_capabilities: Collection[str],
    assignee_id: UUID | None,
) -> tuple[str, ...]:
    """Actions whose legality and authority checks pass now; field validation is not applied."""
    allowed: list[str] = []
    for action in TRANSITION_ACTIONS:
        if status not in TRANSITIONS[action][0]:
            continue
        if action in ("START", "SUBMIT"):
            ok = MEMBER_WRITE in actor_capabilities and actor_id == assignee_id
        elif action in ("VERIFY_CLOSE", "REOPEN"):
            ok = ISSUE_VERIFY in actor_capabilities and actor_id != assignee_id
        else:
            ok = ISSUE_MANAGE in actor_capabilities
        if ok:
            allowed.append(action)
    return tuple(allowed)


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
    rule = TRANSITIONS.get(action)
    if rule is None or status not in rule[0]:
        raise IllegalTransition(f"{action} is not allowed from {status}")
    to_status = rule[1]

    if action in ("START", "SUBMIT"):
        if MEMBER_WRITE not in actor_capabilities or actor_id != assignee_id:
            raise CapabilityDenied(f"{action} requires the assignee with {MEMBER_WRITE}")
    elif action in ("VERIFY_CLOSE", "REOPEN"):
        if ISSUE_VERIFY not in actor_capabilities:
            raise CapabilityDenied(f"{action} requires {ISSUE_VERIFY}")
        if actor_id == assignee_id:
            raise DualControlViolation(f"{action} must be done by someone other than the assignee")
    elif ISSUE_MANAGE not in actor_capabilities:
        raise CapabilityDenied(f"{action} requires {ISSUE_MANAGE}")

    if action in _NOTE_REQUIRED and not note.strip():
        raise TransitionInvalid("note", "required")
    if action == "SUBMIT" and not evidence_revision_ids and repair_revision_id is None:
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

"""Pure role -> capability mapping."""

import pytest

from nanobim_backend.domain import capabilities as c

NEVER = {c.TECHNICAL_APPROVE, c.MODEL_APPROVE, c.MODEL_EXECUTE, c.SKILL_PUBLISH, c.ORG_ADMIN}
EXPECTED = {
    "VIEWER": {c.PROJECT_READ, c.MODEL_READ},
    "ENGINEER": {c.PROJECT_READ, c.MEMBER_WRITE, c.MODEL_READ},
    "REVIEWER": {c.PROJECT_READ, c.MEMBER_WRITE, c.ISSUE_MANAGE, c.ISSUE_VERIFY, c.MODEL_READ},
    "PROJECT_MANAGER": {
        c.PROJECT_READ,
        c.PROJECT_MANAGE,
        c.MEMBER_WRITE,
        c.ISSUE_MANAGE,
        c.ISSUE_VERIFY,
        c.MODEL_READ,
    },
}


@pytest.mark.parametrize(
    ("role", "capability"),
    [(r, cap) for r in EXPECTED for cap in sorted(c.CAPABILITIES)],
)
def test_role_capability_pair(role: str, capability: str) -> None:
    assert (capability in c.capabilities_for_roles([role])) == (capability in EXPECTED[role])


def test_canonical_names() -> None:
    assert len(c.CAPABILITIES) == 11
    assert all(set(v) <= c.CAPABILITIES for v in EXPECTED.values())
    assert not NEVER & set().union(*EXPECTED.values())


@pytest.mark.parametrize("role", ["ADMIN", "viewer", "", "project_manager"])
def test_unknown_role_grants_nothing(role: str) -> None:
    assert c.capabilities_for_roles([role]) == frozenset()


def test_roles_union_and_empty() -> None:
    assert c.capabilities_for_roles(["VIEWER", "ENGINEER", "BOGUS"]) == frozenset(
        EXPECTED["ENGINEER"]
    )
    assert c.capabilities_for_roles([]) == frozenset()

"""Canonical capability names (PRD chapter 02) and the default role -> capability mapping."""

from __future__ import annotations

from collections.abc import Iterable
from types import MappingProxyType

ORG_ADMIN = "org.admin"
# Keycloak realm role that grants ORG_ADMIN; read from the access token on every request.
ORG_ADMIN_REALM_ROLE = "nanobim-org-admin"
PROJECT_MANAGE = "project.manage"
PROJECT_READ = "project.read"
MEMBER_WRITE = "member.write"
ISSUE_MANAGE = "issue.manage"
ISSUE_VERIFY = "issue.verify"
TECHNICAL_APPROVE = "technical.approve"
MODEL_READ = "model.read"
MODEL_APPROVE = "model.approve"
MODEL_EXECUTE = "model.execute"
SKILL_PUBLISH = "skill.publish"

CAPABILITIES = frozenset(
    {
        ORG_ADMIN,
        PROJECT_MANAGE,
        PROJECT_READ,
        MEMBER_WRITE,
        ISSUE_MANAGE,
        ISSUE_VERIFY,
        TECHNICAL_APPROVE,
        MODEL_READ,
        MODEL_APPROVE,
        MODEL_EXECUTE,
        SKILL_PUBLISH,
    }
)

# Read-only capabilities stay usable on an archived project.
READ_CAPABILITIES = frozenset({PROJECT_READ, MODEL_READ})

# Capabilities an operator may grant to a member on top of their roles.
GRANTABLE = frozenset({TECHNICAL_APPROVE})

_BASE = frozenset({PROJECT_READ})

# technical.approve, model.approve, model.execute and skill.publish are never implied by a role.
ROLE_CAPABILITIES = MappingProxyType(
    {
        "VIEWER": _BASE | {MODEL_READ},
        "ENGINEER": _BASE | {MEMBER_WRITE, MODEL_READ},
        "REVIEWER": _BASE | {MEMBER_WRITE, ISSUE_MANAGE, ISSUE_VERIFY, MODEL_READ},
        "PROJECT_MANAGER": _BASE
        | {PROJECT_MANAGE, MEMBER_WRITE, ISSUE_MANAGE, ISSUE_VERIFY, MODEL_READ},
    }
)


def capabilities_for_roles(roles: Iterable[str]) -> frozenset[str]:
    """Union of the default capabilities of ``roles``; unknown role strings grant nothing."""
    granted: frozenset[str] = frozenset()
    for role in roles:
        granted |= ROLE_CAPABILITIES.get(role, frozenset())
    return granted


def effective_capabilities(roles: Iterable[str], granted: Iterable[str]) -> frozenset[str]:
    """Role capabilities plus the grantable ``granted`` ones; other strings are ignored."""
    return capabilities_for_roles(roles) | (frozenset(granted) & GRANTABLE)

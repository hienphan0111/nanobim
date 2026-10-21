"""Project membership wire mapping."""

from __future__ import annotations

from nanobim_backend.app.ports import MemberRow


def to_public_membership(row: MemberRow) -> dict[str, object]:
    """The ``membership.json`` wire form."""
    return {
        "userId": str(row.user_id),
        "roles": list(row.roles),
        "active": row.active,
        "revision": row.revision,
    }

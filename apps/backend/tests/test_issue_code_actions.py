"""Issue ``code``, caller ``allowedActions`` and member ``displayName`` on real PostgreSQL."""

from __future__ import annotations

import itertools
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.issues import create_issue
from nanobim_backend.domain.capabilities import ISSUE_MANAGE, ISSUE_VERIFY, MEMBER_WRITE
from nanobim_backend.domain.issues import (
    ISSUE_STATUSES,
    TRANSITION_ACTIONS,
    CapabilityDenied,
    DualControlViolation,
    IllegalTransition,
    allowed_actions,
    decide_transition,
)
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_authorization import member, project, tenant, token, user
from tests.test_issues_create import body, post, setup
from tests.test_issues_create import client as client

CAPS = (MEMBER_WRITE, ISSUE_MANAGE, ISSUE_VERIFY)
CAP_SETS = [frozenset(c) for n in range(len(CAPS) + 1) for c in itertools.combinations(CAPS, n)]


def _accepted(status: str, action: str, caps: frozenset[str], is_assignee: bool) -> bool:
    actor, assignee = uuid.uuid4(), uuid.uuid4()
    try:
        decide_transition(
            status=status,
            action=action,
            actor_id=assignee if is_assignee else actor,
            actor_capabilities=caps,
            assignee_id=assignee,
            new_assignee_id=uuid.uuid4() if action == "REASSIGN" else None,
            new_assignee_eligible=True,
            note="ok",
            evidence_revision_ids=[uuid.uuid4()],
            repair_revision_id=None,
        )
    except (IllegalTransition, CapabilityDenied, DualControlViolation):
        return False
    return True


@pytest.mark.parametrize(
    ("status", "caps", "is_assignee"),
    list(itertools.product(ISSUE_STATUSES, CAP_SETS, (True, False))),
)
def test_allowed_actions_agree_with_decide_transition(
    status: str, caps: frozenset[str], is_assignee: bool
) -> None:
    actor, other = uuid.uuid4(), uuid.uuid4()
    offered = allowed_actions(
        status=status,
        actor_id=actor,
        actor_capabilities=caps,
        assignee_id=actor if is_assignee else other,
    )
    expected = tuple(a for a in TRANSITION_ACTIONS if _accepted(status, a, caps, is_assignee))
    assert offered == expected


def test_creates_get_consecutive_codes_per_project_and_caller_actions(
    client: TestClient, db_engine: Engine
) -> None:
    t, pid, uid, sub, assignee = setup(db_engine)
    first = post(client, pid, sub, body(assignee))
    second = post(client, pid, sub, body(assignee))
    assert first.status_code == second.status_code == 201, (first.text, second.text)
    assert [first.json()["code"], second.json()["code"]] == ["ISS-1", "ISS-2"]
    # REVIEWER on an OPEN issue it is not assigned to: manage actions only.
    assert first.json()["allowedActions"] == ["TRIAGE", "REASSIGN"]
    assert first.json()["attachmentRevisionIds"] == []

    read = client.get(f"/v2/projects/{pid}/issues/{first.json()['id']}", headers=token(sub))
    assert read.json()["code"] == "ISS-1"

    other = project(db_engine, t)  # each project numbers from 1
    member(db_engine, t, other, uid, "REVIEWER")
    member(db_engine, t, other, assignee, "ENGINEER")
    assert post(client, other, sub, body(assignee)).json()["code"] == "ISS-1"


def test_assignee_sees_only_own_actions(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub, _ = setup(db_engine)
    engineer, engineer_sub = user(db_engine, t)
    member(db_engine, t, pid, engineer, "ENGINEER")
    created = post(client, pid, sub, body(engineer)).json()
    seen = client.get(f"/v2/projects/{pid}/issues/{created['id']}", headers=token(engineer_sub))
    assert seen.status_code == 200 and seen.json()["allowedActions"] == []


def test_concurrent_creates_get_distinct_consecutive_codes(db_engine: Engine) -> None:
    t, pid, uid, _, assignee = setup(db_engine)
    scope = ProjectScope(t, pid, uid, frozenset({ISSUE_MANAGE}))

    def attempt() -> int:
        with SqlUnitOfWork(db_engine) as uow:
            return create_issue(uow, scope, body(assignee), uuid.uuid4()).number

    with ThreadPoolExecutor(8) as pool:
        numbers = sorted(pool.map(lambda _: attempt(), range(8)))
    assert numbers == list(range(1, 9))


def test_migration_0034_backfills_in_created_order_and_continues(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE issues_0034_backfill")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/issues_0034_backfill")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0033")
            conn.commit()
        t = tenant(engine)
        assignee, _ = user(engine, t)
        pid, other = project(engine, t), project(engine, t)
        # Inserted out of created_at order: numbering follows created_at, then id.
        late, early, mid = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        with engine.begin() as conn:
            for iid, p, at in (
                (late, pid, "2026-03-01"),
                (early, pid, "2026-01-01"),
                (mid, pid, "2026-02-01"),
                (uuid.uuid4(), other, "2026-05-01"),
            ):
                conn.execute(
                    text(
                        "INSERT INTO issues (id, tenant_id, project_id, title, severity, "
                        "assignee_id, source_kind, created_at, updated_at) VALUES "
                        "(:i, :t, :p, 't', 'LOW', :a, 'GENERAL', :at, :at)"
                    ),
                    {"i": iid, "t": t, "p": p, "a": assignee, "at": at},
                )
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0034")
            conn.commit()
        with engine.begin() as conn:
            rows = conn.execute(
                text("SELECT id, number FROM issues WHERE project_id = :p"), {"p": pid}
            ).all()
            numbers = {r[0]: r[1] for r in rows}
            assert numbers == {early: 1, mid: 2, late: 3}
            new: int = conn.execute(
                text(
                    "INSERT INTO issues (id, tenant_id, project_id, title, severity, "
                    "assignee_id, source_kind) VALUES (gen_random_uuid(), :t, :p, 't', 'LOW', "
                    ":a, 'GENERAL') RETURNING number"
                ),
                {"t": t, "p": pid, "a": assignee},
            ).scalar_one()
            assert new == 4
            assert (
                conn.execute(
                    text("SELECT number FROM issues WHERE project_id = :p"), {"p": other}
                ).scalar_one()
                == 1
            )
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.downgrade(config, "0033")
            conn.commit()
            assert (
                conn.execute(
                    text(
                        "SELECT count(*) FROM information_schema.columns "
                        "WHERE table_name = 'issues' AND column_name = 'number'"
                    )
                ).scalar_one()
                == 0
            )
    finally:
        engine.dispose()


def test_member_display_name_falls_back_to_email_then_empty(
    client: TestClient, db_engine: Engine
) -> None:
    t, pid, _, sub, _ = setup(db_engine)
    named, mailed, bare = (user(db_engine, t)[0] for _ in range(3))
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE users SET display_name = 'Nguyễn Văn A', email = 'a@x.test' WHERE id = :u"
            ),
            {"u": named},
        )
        conn.execute(
            text("UPDATE users SET display_name = '', email = 'b@x.test' WHERE id = :u"),
            {"u": mailed},
        )
    for uid in (named, mailed, bare):
        member(db_engine, t, pid, uid, "ENGINEER")
    resp = client.get(f"/v2/projects/{pid}/members", headers=token(sub))
    assert resp.status_code == 200, resp.text
    names = {m["userId"]: m["displayName"] for m in resp.json()["items"]}
    assert names[str(named)] == "Nguyễn Văn A"
    assert names[str(mailed)] == "b@x.test"
    assert names[str(bare)] == ""

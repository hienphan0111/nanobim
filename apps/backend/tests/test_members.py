"""/v2/projects/{projectId}/members (listMembers, manageMembers) on real PostgreSQL."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, event, text
from sqlalchemy.exc import IntegrityError, OperationalError

from nanobim_backend.api.main import create_app
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.members import manage_members
from nanobim_backend.app.ports import OpenWork
from nanobim_backend.domain.capabilities import PROJECT_MANAGE
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def setup(engine: Engine) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, "VIEWER")
    return t, pid, uid, sub


def url(pid: uuid.UUID) -> str:
    return f"/v2/projects/{pid}/members"


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "listMembers", resp)


def test_viewer_lists_active_and_inactive_with_etag(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    gone, _ = user(db_engine, t)
    member(db_engine, t, pid, gone, "ENGINEER", active=False)
    resp = client.get(url(pid), headers=token(sub))
    assert resp.status_code == 200
    conforms(client, resp)
    body = resp.json()
    assert resp.headers["ETag"].startswith('"')
    assert body["snapshotToken"] == "1"
    assert body["nextCursor"] is None
    by_user = {m["userId"]: m for m in body["items"]}
    assert by_user[str(uid)] == {
        "userId": str(uid),
        "roles": ["VIEWER"],
        "active": True,
        "revision": 1,
        "displayName": by_user[str(uid)]["displayName"],
    }
    assert by_user[str(gone)]["active"] is False
    assert [m["userId"] for m in body["items"]] == [str(uid), str(gone)]


def _set_names(engine: Engine, uid: uuid.UUID, name: str, email: str | None) -> None:
    with engine.begin() as conn:
        conn.execute(
            text("UPDATE users SET display_name = :n, email = :e WHERE id = :u"),
            {"n": name, "e": email, "u": uid},
        )


def test_display_name_fallbacks_and_inactive_keep_name(
    client: TestClient, db_engine: Engine
) -> None:
    t, pid, _, sub = setup(db_engine)
    cases: dict[str, tuple[str, str | None, str]] = {
        "named": ("  Ada Lovelace ", "ada@x.io", "Ada Lovelace"),
        "email": ("", "bob@x.io", "bob@x.io"),
        "empty": ("", None, ""),
        "blank": ("   ", "carol@x.io", "carol@x.io"),
        "blank_none": ("  ", " ", ""),
        "tabs": ("\t\n ", "\tdan@x.io\n", "dan@x.io"),
    }
    ids: dict[str, uuid.UUID] = {}
    for key, (name, email, _) in cases.items():
        ids[key], _ = user(db_engine, t)
        member(db_engine, t, pid, ids[key], "VIEWER", active=False)
        _set_names(db_engine, ids[key], name, email)
    resp = client.get(url(pid), headers=token(sub))
    conforms(client, resp)
    by_user = {m["userId"]: m for m in resp.json()["items"]}
    for key, (_, _, expected) in cases.items():
        assert by_user[str(ids[key])]["active"] is False
        assert by_user[str(ids[key])]["displayName"] == expected, key


def test_manage_members_returns_trimmed_name_or_email(
    client: TestClient, db_engine: Engine
) -> None:
    t, pid, _, sub = manager_setup(db_engine)
    named, _ = user(db_engine, t)
    mailed, _ = user(db_engine, t)
    _set_names(db_engine, named, " Ada Lovelace ", "ada@x.io")
    _set_names(db_engine, mailed, "\t", "bob@x.io")
    changes = [
        {"action": "ADD", "userId": str(u), "roles": ["VIEWER"], "reason": "r"}
        for u in (named, mailed)
    ]
    resp = patch(client, pid, sub, changes, etag_of(client, pid, sub))
    assert resp.status_code == 200, resp.text
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "manageMembers", resp)
    names = {m["userId"]: m["displayName"] for m in resp.json()["members"]}
    assert names == {str(named): "Ada Lovelace", str(mailed): "bob@x.io"}


def test_list_members_statement_count_independent_of_page_size(
    client: TestClient, db_engine: Engine
) -> None:
    t, pid, _, sub = setup(db_engine)
    assert client.get(url(pid), headers=token(sub)).status_code == 200  # warm-up
    counts: list[int] = []
    for extra in (0, 10):
        for _ in range(extra):
            other, _ = user(db_engine, t)
            member(db_engine, t, pid, other, "VIEWER")
        selects: list[str] = []

        def spy(*args: object, _sink: list[str] = selects) -> None:
            _sink.append(str(args[2]))

        event.listen(db_engine, "before_cursor_execute", spy)
        try:
            assert client.get(url(pid), headers=token(sub)).status_code == 200
        finally:
            event.remove(db_engine, "before_cursor_execute", spy)
        counts.append(len(selects))
    assert counts[0] == counts[1]


def test_non_member_and_other_tenant_are_404(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, _ = setup(db_engine)
    _, stranger = user(db_engine, t)
    assert client.get(url(pid), headers=token(stranger)).status_code == 404
    t2 = tenant(db_engine)
    p2 = project(db_engine, t2)
    _, sub = setup(db_engine)[2:]
    assert client.get(url(p2), headers=token(sub)).status_code == 404


def test_pages_ordered_without_duplicates(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = setup(db_engine)
    # 120 members over 4 distinct instants (30 each), so the user_id tiebreak is exercised
    # across page boundaries.
    for _ in range(119):
        other, _ = user(db_engine, t)
        member(db_engine, t, pid, other, "VIEWER")
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET created_at = TIMESTAMPTZ '2026-01-01 00:00:00+00' "
                "+ (rn % 4) * INTERVAL '1 hour' FROM ("
                "SELECT user_id AS u, row_number() OVER (ORDER BY user_id) AS rn "
                "FROM project_memberships WHERE project_id = :p) s "
                "WHERE project_id = :p AND user_id = s.u"
            ),
            {"p": pid},
        )
        expected = [
            str(r[0])
            for r in conn.execute(
                text(
                    "SELECT user_id FROM project_memberships WHERE project_id = :p "
                    "ORDER BY created_at, user_id"
                ),
                {"p": pid},
            )
        ]
    seen: list[str] = []
    cursor = None
    pages = 0
    while True:
        params: dict[str, object] = {"limit": 50}
        if cursor:
            params["cursor"] = cursor
        resp = client.get(url(pid), params=params, headers=token(sub))
        assert resp.status_code == 200
        conforms(client, resp)
        body = resp.json()
        seen += [m["userId"] for m in body["items"]]
        pages += 1
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert pages == 3
    assert len(seen) == len(set(seen)) == 120
    assert seen == expected
    assert seen != sorted(seen)


def test_revision_bump_invalidates_cursor_and_changes_etag(
    client: TestClient, db_engine: Engine
) -> None:
    t, pid, _, sub = setup(db_engine)
    for _ in range(2):
        other, _ = user(db_engine, t)
        member(db_engine, t, pid, other, "VIEWER")
    first = client.get(url(pid), params={"limit": 1}, headers=token(sub))
    cursor = first.json()["nextCursor"]
    assert cursor
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE projects SET members_revision = members_revision + 1 WHERE id = :p"),
            {"p": pid},
        )
    resp = client.get(url(pid), params={"cursor": cursor}, headers=token(sub))
    assert resp.status_code == 422
    assert resp.json()["code"] == "CURSOR_INVALID"
    conforms(client, resp)
    again = client.get(url(pid), headers=token(sub))
    assert again.headers["ETag"] != first.headers["ETag"]
    assert again.json()["snapshotToken"] == "2"


def test_members_revision_must_be_positive(db_engine: Engine) -> None:
    _, pid, _, _ = setup(db_engine)
    with (
        pytest.raises(IntegrityError, match="ck_projects_members_revision"),
        db_engine.begin() as c,
    ):
        c.execute(text("UPDATE projects SET members_revision = 0 WHERE id = :p"), {"p": pid})


def test_member_changes_cannot_commit_between_revision_and_rows(db_engine: Engine) -> None:
    t, pid, uid, _ = setup(db_engine)
    update_member = text(
        "UPDATE project_memberships SET roles = ARRAY['ENGINEER'], revision = revision + 1 "
        "WHERE project_id = :p AND user_id = :u"
    )
    bump_revision = text(
        "UPDATE projects SET members_revision = members_revision + 1 WHERE id = :p"
    )
    params = {"p": pid, "u": uid}
    with SqlUnitOfWork(db_engine) as reader:
        assert reader.members.members_revision(pid) == 1
        # A writer must not publish new rows while this page still carries revision 1.
        with (
            pytest.raises(OperationalError, match="lock timeout"),
            db_engine.begin() as writer,
        ):
            writer.execute(text("SET LOCAL lock_timeout = '200ms'"))
            writer.execute(update_member, params)
            writer.execute(bump_revision, params)
        rows = reader.members.list(t, pid, None, 50)
        assert [(row.roles, row.revision) for row in rows] == [(("VIEWER",), 1)]
    # The lock lasts only for the page transaction; subsequent reads see the new set.
    with db_engine.begin() as writer:
        writer.execute(text("SET LOCAL lock_timeout = '1s'"))
        writer.execute(update_member, params)
        writer.execute(bump_revision, params)
    with SqlUnitOfWork(db_engine) as reader:
        assert reader.members.members_revision(pid) == 2
        rows = reader.members.list(t, pid, None, 50)
        assert [(row.roles, row.revision) for row in rows] == [(("ENGINEER",), 2)]


def test_cursor_is_bound_to_caller_and_project(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    other, other_sub = user(db_engine, t)
    member(db_engine, t, pid, other, "VIEWER")
    second_project = project(db_engine, t)
    member(db_engine, t, second_project, uid, "VIEWER")
    cursor = client.get(url(pid), params={"limit": 1}, headers=token(sub)).json()["nextCursor"]
    assert cursor
    for target, caller in ((pid, other_sub), (second_project, sub)):
        resp = client.get(url(target), params={"cursor": cursor}, headers=token(caller))
        assert resp.status_code == 422
        assert resp.json()["code"] == "CURSOR_INVALID"
        conforms(client, resp)


def test_migration_0011_roundtrip(pg_server: str) -> None:
    from alembic import command
    from alembic.config import Config

    from nanobim_backend.infra.db import make_engine
    from nanobim_backend.infra.migrate import MIGRATIONS_DIR, upgrade

    name = f"nanobim_{uuid.uuid4().hex}"
    admin = make_engine(f"{pg_server}/postgres")
    with admin.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    admin.dispose()
    url_ = f"{pg_server}/{name}"
    upgrade(url_)
    engine = make_engine(url_)
    column = text(
        "SELECT 1 FROM information_schema.columns "
        "WHERE table_name = 'project_memberships' AND column_name = 'created_at'"
    )
    index = text("SELECT 1 FROM pg_indexes WHERE indexname = 'ix_project_memberships_page'")
    try:
        config = Config()
        config.set_main_option("script_location", str(MIGRATIONS_DIR))
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            assert conn.execute(column).first()
            assert conn.execute(index).first()
            command.downgrade(config, "0010")
            conn.commit()
            assert not conn.execute(column).first()
            assert not conn.execute(index).first()
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(column).first()
            assert conn.execute(index).first()
    finally:
        engine.dispose()


def test_migration_0010_roundtrip(pg_server: str) -> None:
    from alembic import command
    from alembic.config import Config

    from nanobim_backend.infra.db import make_engine
    from nanobim_backend.infra.migrate import MIGRATIONS_DIR, upgrade

    name = f"nanobim_{uuid.uuid4().hex}"
    admin = make_engine(f"{pg_server}/postgres")
    with admin.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    admin.dispose()
    url_ = f"{pg_server}/{name}"
    upgrade(url_)
    engine = make_engine(url_)
    query = text(
        "SELECT 1 FROM information_schema.columns "
        "WHERE table_name = 'projects' AND column_name = 'members_revision'"
    )
    try:
        config = Config()
        config.set_main_option("script_location", str(MIGRATIONS_DIR))
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            assert conn.execute(query).first()
            command.downgrade(config, "0009")
            conn.commit()
            assert not conn.execute(query).first()
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(query).first()
    finally:
        engine.dispose()


# --- manageMembers -------------------------------------------------------------------------


class FakeOpenWork:
    def __init__(self, issues: int = 0, approvals: int = 0) -> None:
        self.counts = (issues, approvals)

    def open_work(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> OpenWork:
        return OpenWork(*self.counts)


def manager_setup(engine: Engine) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, "PROJECT_MANAGER")
    return t, pid, uid, sub


def etag_of(client: TestClient, pid: uuid.UUID, sub: str) -> str:
    etag: str = client.get(url(pid), headers=token(sub)).headers["ETag"]
    return etag


def patch(
    client: TestClient,
    pid: uuid.UUID,
    sub: str,
    changes: Sequence[Mapping[str, object]],
    etag: str | None,
    key: uuid.UUID | None = None,
) -> httpx.Response:
    headers = {**token(sub), "Idempotency-Key": str(key or uuid.uuid4())}
    if etag is not None:
        headers["If-Match"] = etag
    resp: httpx.Response = client.patch(url(pid), json={"changes": changes}, headers=headers)
    return resp


def audit_rows(engine: Engine, pid: uuid.UUID) -> list[tuple[uuid.UUID, int, str]]:
    with engine.connect() as conn:
        rows = conn.execute(
            text(
                "SELECT entity_id, entity_revision, reason FROM audit_records "
                "WHERE project_id = :p AND action = 'manageMembers' ORDER BY occurred_at, id"
            ),
            {"p": pid},
        )
        return [(r[0], r[1], r[2]) for r in rows]


def set_revision(engine: Engine, pid: uuid.UUID) -> int:
    with engine.connect() as conn:
        return int(
            conn.execute(
                text("SELECT members_revision FROM projects WHERE id = :p"), {"p": pid}
            ).scalar_one()
        )


def test_add_update_remove_bump_once_with_audit(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = manager_setup(db_engine)
    a, _ = user(db_engine, t)
    b, _ = user(db_engine, t)
    member(db_engine, t, pid, b, "VIEWER")
    etag = etag_of(client, pid, sub)
    resp = patch(
        client,
        pid,
        sub,
        [
            {"action": "ADD", "userId": str(a), "roles": ["ENGINEER"], "reason": "join"},
            {"action": "UPDATE", "userId": str(b), "roles": ["REVIEWER"], "reason": "promote"},
        ],
        etag,
    )
    assert resp.status_code == 200, resp.text
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "manageMembers", resp)
    assert resp.json()["revision"] == 2
    assert resp.headers["ETag"] != etag
    assert resp.headers["ETag"] == etag_of(client, pid, sub)
    members = {m["userId"]: m for m in resp.json()["members"]}
    assert members[str(a)]["revision"] == 1 and members[str(b)]["revision"] == 2
    # rows from one transaction share occurred_at, so their relative order is unspecified
    assert {(r[0], r[2]) for r in audit_rows(db_engine, pid)} == {(a, "join"), (b, "promote")}
    resp2 = patch(
        client,
        pid,
        sub,
        [{"action": "REMOVE", "userId": str(b), "reason": "left"}],
        resp.headers["ETag"],
    )
    assert resp2.status_code == 200, resp2.text
    assert resp2.json()["revision"] == 3
    assert resp2.json()["members"] == [
        {
            "userId": str(b),
            "roles": ["REVIEWER"],
            "active": False,
            "revision": 3,
            "displayName": members[str(b)]["displayName"],
        }
    ]
    assert len(audit_rows(db_engine, pid)) == 3


def test_readd_inactive_reactivates(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = manager_setup(db_engine)
    gone, _ = user(db_engine, t)
    member(db_engine, t, pid, gone, "VIEWER", active=False)
    created = text(
        "SELECT created_at FROM project_memberships WHERE project_id = :p AND user_id = :u"
    )
    with db_engine.connect() as conn:
        before: datetime = conn.execute(created, {"p": pid, "u": gone}).scalar_one()
    resp = patch(
        client,
        pid,
        sub,
        [{"action": "ADD", "userId": str(gone), "roles": ["ENGINEER"], "reason": "back"}],
        etag_of(client, pid, sub),
    )
    assert resp.status_code == 200
    with db_engine.connect() as conn:
        assert conn.execute(created, {"p": pid, "u": gone}).scalar_one() == before
    assert resp.json()["members"][0] == {
        "userId": str(gone),
        "roles": ["ENGINEER"],
        "active": True,
        "revision": 2,
        "displayName": resp.json()["members"][0]["displayName"],
    }


def test_stale_and_missing_if_match(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = manager_setup(db_engine)
    a, _ = user(db_engine, t)
    change = [{"action": "ADD", "userId": str(a), "roles": ["VIEWER"], "reason": "r"}]
    assert patch(client, pid, sub, change, None).status_code == 428
    stale = patch(client, pid, sub, change, '"stale"')
    assert stale.status_code == 409
    assert stale.json()["details"]["currentRevision"] == 1
    assert set_revision(db_engine, pid) == 1


def test_concurrent_same_etag_one_wins(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = manager_setup(db_engine)
    etag = etag_of(client, pid, sub)
    users = [user(db_engine, t)[0] for _ in range(2)]

    def go(u: uuid.UUID) -> int:
        change = [{"action": "ADD", "userId": str(u), "roles": ["VIEWER"], "reason": "r"}]
        return patch(client, pid, sub, change, etag).status_code

    with ThreadPoolExecutor(2) as pool:
        codes = sorted(pool.map(go, users))
    assert codes == [200, 409]
    assert set_revision(db_engine, pid) == 2


def test_last_manager_guard_and_swap(client: TestClient, db_engine: Engine) -> None:
    t, pid, mgr, sub = manager_setup(db_engine)
    new, _ = user(db_engine, t)
    etag = etag_of(client, pid, sub)
    remove = patch(
        client, pid, sub, [{"action": "REMOVE", "userId": str(mgr), "reason": "r"}], etag
    )
    assert remove.status_code == 409 and remove.json()["code"] == "LAST_PROJECT_MANAGER"
    demote = patch(
        client,
        pid,
        sub,
        [{"action": "UPDATE", "userId": str(mgr), "roles": ["VIEWER"], "reason": "r"}],
        etag,
    )
    assert demote.status_code == 409 and demote.json()["code"] == "LAST_PROJECT_MANAGER"
    swap = patch(
        client,
        pid,
        sub,
        [
            {"action": "ADD", "userId": str(new), "roles": ["PROJECT_MANAGER"], "reason": "r"},
            {"action": "REMOVE", "userId": str(mgr), "reason": "r"},
        ],
        etag,
    )
    assert swap.status_code == 200, swap.text


def test_open_work_blocks_remove_and_changes_nothing(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = manager_setup(db_engine)
    eng, _ = user(db_engine, t)
    member(db_engine, t, pid, eng, "ENGINEER")
    assert isinstance(client.app, FastAPI)

    class BusyUnitOfWork(SqlUnitOfWork):
        @property
        def open_work(self) -> FakeOpenWork:
            return FakeOpenWork(issues=1)

    def factory() -> SqlUnitOfWork:
        return BusyUnitOfWork(db_engine)

    client.app.state.uow_factory = factory
    resp = patch(
        client,
        pid,
        sub,
        [{"action": "REMOVE", "userId": str(eng), "reason": "r"}],
        etag_of(client, pid, sub),
    )
    assert resp.status_code == 409
    assert resp.json()["code"] == "MEMBER_HAS_OPEN_WORK"
    assert resp.json()["details"]["openIssueCount"] == 1
    assert set_revision(db_engine, pid) == 1
    assert audit_rows(db_engine, pid) == []


def test_invalid_third_change_writes_nothing(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = manager_setup(db_engine)
    a, _ = user(db_engine, t)
    b, _ = user(db_engine, t)
    resp = patch(
        client,
        pid,
        sub,
        [
            {"action": "ADD", "userId": str(a), "roles": ["VIEWER"], "reason": "r"},
            {"action": "ADD", "userId": str(b), "roles": ["VIEWER"], "reason": "r"},
            {"action": "ADD", "userId": str(uuid.uuid4()), "roles": ["VIEWER"], "reason": "r"},
        ],
        etag_of(client, pid, sub),
    )
    assert resp.status_code == 422
    assert resp.json()["fieldErrors"][0]["path"] == "/body/changes/2/userId"
    assert set_revision(db_engine, pid) == 1
    assert audit_rows(db_engine, pid) == []
    with db_engine.connect() as conn:
        count: int = conn.execute(
            text("SELECT count(*) FROM project_memberships WHERE project_id = :p"), {"p": pid}
        ).scalar_one()
    assert count == 1


def test_validation_rules(client: TestClient, db_engine: Engine) -> None:
    t, pid, mgr, sub = manager_setup(db_engine)
    a, _ = user(db_engine, t)
    other_tenant_user, _ = user(db_engine, tenant(db_engine))
    etag = etag_of(client, pid, sub)

    def code(change: Sequence[Mapping[str, object]]) -> tuple[int, str]:
        resp = patch(client, pid, sub, change, etag)
        return resp.status_code, resp.json().get("code", "")

    def add(u: uuid.UUID, **extra: object) -> dict[str, object]:
        return {"action": "ADD", "userId": str(u), "reason": "r", "roles": ["VIEWER"], **extra}

    assert code([add(other_tenant_user)])[0] == 422
    assert code([add(a, roles=[])])[0] == 422
    assert code([add(a, roles=["VIEWER", "VIEWER"])])[0] == 422
    assert code([add(a, roles=["ADMIN"])])[0] == 422
    assert code([{"action": "ADD", "userId": str(a), "reason": "r"}])[0] == 422
    assert code([add(a), add(a)])[0] == 422
    assert code([add(mgr)]) == (422, "MEMBER_ALREADY_ACTIVE")
    assert code([{"action": "UPDATE", "userId": str(a), "roles": ["VIEWER"], "reason": "r"}]) == (
        422,
        "MEMBER_NOT_FOUND",
    )
    assert code([{"action": "REMOVE", "userId": str(a), "reason": "r"}]) == (
        422,
        "MEMBER_NOT_FOUND",
    )


def test_handover_must_be_active_member(client: TestClient, db_engine: Engine) -> None:
    t, pid, mgr, sub = manager_setup(db_engine)
    eng, _ = user(db_engine, t)
    member(db_engine, t, pid, eng, "ENGINEER")
    outsider, _ = user(db_engine, t)
    etag = etag_of(client, pid, sub)
    bad = patch(
        client,
        pid,
        sub,
        [{"action": "REMOVE", "userId": str(eng), "handoverUserId": str(outsider), "reason": "r"}],
        etag,
    )
    assert bad.status_code == 422
    good = patch(
        client,
        pid,
        sub,
        [{"action": "REMOVE", "userId": str(eng), "handoverUserId": str(mgr), "reason": "r"}],
        etag,
    )
    assert good.status_code == 200


def test_authorization_outcomes(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, _ = manager_setup(db_engine)
    eng, eng_sub = user(db_engine, t)
    member(db_engine, t, pid, eng, "ENGINEER")
    _, stranger = user(db_engine, t)
    change = [{"action": "ADD", "userId": str(uuid.uuid4()), "roles": ["VIEWER"], "reason": "r"}]
    assert patch(client, pid, eng_sub, change, '"x"').status_code == 403
    assert patch(client, pid, stranger, change, '"x"').status_code == 404
    archived_mgr, archived_sub = user(db_engine, t)
    archived = project(db_engine, t, archived=True)
    member(db_engine, t, archived, archived_mgr, "PROJECT_MANAGER")
    resp = patch(client, archived, archived_sub, change, '"x"')
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"


def test_idempotent_replay(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = manager_setup(db_engine)
    a, _ = user(db_engine, t)
    etag = etag_of(client, pid, sub)
    key = uuid.uuid4()
    change = [{"action": "ADD", "userId": str(a), "roles": ["VIEWER"], "reason": "r"}]
    first = patch(client, pid, sub, change, etag, key)
    second = patch(client, pid, sub, change, etag, key)
    assert first.status_code == second.status_code == 200
    assert second.json() == first.json()
    assert set_revision(db_engine, pid) == 2
    assert len(audit_rows(db_engine, pid)) == 1


def _stale_scope(t: uuid.UUID, pid: uuid.UUID, uid: uuid.UUID) -> ProjectScope:
    # What the route computed before another transaction changed the project.
    return ProjectScope(t, pid, uid, frozenset({PROJECT_MANAGE}))


def _run_manage(engine: Engine, scope: ProjectScope, target: uuid.UUID) -> AppError | None:
    uow = SqlUnitOfWork(engine)
    change = [{"action": "ADD", "userId": str(target), "roles": ["PROJECT_MANAGER"], "reason": "r"}]
    try:
        with uow:
            manage_members(
                uow,
                scope,
                make_etag("project-members", str(scope.project_id), 1),
                change,
                uuid.uuid4(),
            )
    except AppError as exc:
        return exc
    return None


def _counts(engine: Engine, pid: uuid.UUID) -> tuple[int, int, int]:
    with engine.connect() as conn:
        n: int = conn.execute(
            text("SELECT count(*) FROM project_memberships WHERE project_id = :p"), {"p": pid}
        ).scalar_one()
    return n, set_revision(engine, pid), len(audit_rows(engine, pid))


def test_revoked_manager_cannot_write_after_authorizing(db_engine: Engine) -> None:
    t, pid, uid, _ = manager_setup(db_engine)
    other, _ = user(db_engine, t)
    member(db_engine, t, pid, other, "PROJECT_MANAGER")
    target, _ = user(db_engine, t)
    scope = _stale_scope(t, pid, uid)
    before = _counts(db_engine, pid)
    with db_engine.begin() as conn:  # B demotes A and commits after A authorized
        conn.execute(
            text(
                "UPDATE project_memberships SET roles = '{VIEWER}' "
                "WHERE project_id = :p AND user_id = :u"
            ),
            {"p": pid, "u": uid},
        )
    err = _run_manage(db_engine, scope, target)
    assert err is not None and err.status == 403
    assert _counts(db_engine, pid) == before

    with db_engine.begin() as conn:  # now removed entirely
        conn.execute(
            text(
                "UPDATE project_memberships SET active = false WHERE project_id=:p AND user_id=:u"
            ),
            {"p": pid, "u": uid},
        )
    err = _run_manage(db_engine, scope, target)
    assert err is not None and err.status == 404
    assert _counts(db_engine, pid) == before


def test_archive_after_authorizing_gives_project_archived(db_engine: Engine) -> None:
    t, pid, uid, _ = manager_setup(db_engine)
    target, _ = user(db_engine, t)
    scope = _stale_scope(t, pid, uid)
    before = _counts(db_engine, pid)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": pid})
    err = _run_manage(db_engine, scope, target)
    assert err is not None and err.code == "PROJECT_ARCHIVED"
    assert _counts(db_engine, pid) == before

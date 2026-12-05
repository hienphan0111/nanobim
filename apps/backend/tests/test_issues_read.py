"""listIssues, getIssue and the issue-backed open-work check on real PostgreSQL."""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_members import etag_of, manager_setup, patch


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def setup(engine: Engine) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, "VIEWER")
    return t, pid, uid, sub


def seed(
    engine: Engine, t: uuid.UUID, pid: uuid.UUID, assignee: uuid.UUID, **cols: Any
) -> uuid.UUID:
    row: dict[str, Any] = {
        "id": uuid.uuid4(),
        "tenant_id": t,
        "project_id": pid,
        "title": "t",
        "severity": "LOW",
        "assignee_id": assignee,
        "source_kind": "GENERAL",
        **cols,
    }
    names = ", ".join(row)
    values = ", ".join(f":{k}" for k in row)
    with engine.begin() as conn:
        conn.execute(text(f"INSERT INTO issues ({names}) VALUES ({values})"), row)
    return uuid.UUID(str(row["id"]))


def url(pid: uuid.UUID, issue: object = "") -> str:
    return f"/v2/projects/{pid}/issues" + (f"/{issue}" if issue else "")


def ids(resp: httpx.Response) -> set[str]:
    assert resp.status_code == 200, resp.text
    return {i["id"] for i in resp.json()["items"]}


def test_each_filter_returns_exactly_the_matches(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    other, _ = user(db_engine, t)
    rev = uuid.uuid4()
    a = seed(db_engine, t, pid, uid, status="IN_PROGRESS", title="Cracked Slab_1")
    b = seed(db_engine, t, pid, other, severity="CRITICAL", title="door")
    c = seed(
        db_engine,
        t,
        pid,
        other,
        source_kind="DOCUMENT",
        source_document_revision_id=rev,
        source_page_index=3,
        title="Slab%",
    )

    def get(**params: str) -> httpx.Response:
        resp: httpx.Response = client.get(url(pid), params=params, headers=token(sub))
        return resp

    assert ids(get(status="IN_PROGRESS")) == {str(a)}
    assert ids(get(assigneeId=str(other))) == {str(b), str(c)}
    assert ids(get(severity="CRITICAL")) == {str(b)}
    assert ids(get(q="SLAB")) == {str(a), str(c)}
    assert ids(get(q="slab_")) == {str(a)}
    assert ids(get(q="b%")) == {str(c)}
    assert ids(get(q="%")) == {str(c)}
    assert ids(get(q="ISS-3")) == ids(get(q=" iss-3 ")) == {str(c)}
    assert ids(get(q="ISS-30")) == set()
    assert ids(get(sourceRevisionId=str(rev))) == {str(c)}
    assert ids(get(status="OPEN", assigneeId=str(other))) == {str(b), str(c)}
    resp = get()
    conforms(client, "listIssues", resp)
    source = next(i for i in resp.json()["items"] if i["id"] == str(c))["source"]
    assert source == {"kind": "DOCUMENT", "documentRevisionId": str(rev), "pageIndex": 3}


def test_invalid_filters(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    for params, code, path in [
        ({"status": "DONE"}, 422, "/query/status"),
        ({"discipline": "ARC"}, 422, "/query/discipline"),
        ({"severity": "NOPE"}, 400, "/query/severity"),
        ({"overdue": "maybe"}, 400, "/query/overdue"),
        ({"assigneeId": "x"}, 400, "/query/assigneeId"),
    ]:
        resp = client.get(url(pid), params=params, headers=token(sub))
        assert resp.status_code == code, params
        assert resp.json()["fieldErrors"][0]["path"] == path


def set_timezone(engine: Engine, pid: uuid.UUID, tz: str) -> None:
    with engine.begin() as conn:
        conn.execute(text("UPDATE projects SET timezone = :z WHERE id = :p"), {"z": tz, "p": pid})


def test_overdue_uses_project_timezone(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    set_timezone(db_engine, pid, "Asia/Ho_Chi_Minh")
    today = seed(db_engine, t, pid, uid, due_date=date(2026, 10, 21))
    late = seed(db_engine, t, pid, uid, due_date=date(2026, 10, 20))
    future = seed(db_engine, t, pid, uid, due_date=date(2026, 10, 22))
    closed = seed(db_engine, t, pid, uid, due_date=date(2026, 10, 1), status="CLOSED")
    nodue = seed(db_engine, t, pid, uid)
    # 16:30Z = 23:30 on 10-21 in Ho Chi Minh: due today is not overdue.
    evening = datetime(2026, 10, 21, 16, 30, tzinfo=UTC)
    # 17:30Z = 00:30 on 10-22 locally: due 10-21 is overdue though UTC is still 10-21.
    after_midnight = datetime(2026, 10, 21, 17, 30, tzinfo=UTC)
    for now, overdue in [(evening, {late}), (after_midnight, {late, today})]:
        got = overdue_now(client, pid, sub, now, "true")
        assert got == {str(i) for i in overdue}
        rest = {today, late, future, closed, nodue} - overdue
        assert overdue_now(client, pid, sub, now, "false") == {str(i) for i in rest}


def overdue_now(client: TestClient, pid: uuid.UUID, sub: str, now: datetime, flag: str) -> set[str]:
    headers = token(sub)
    assert isinstance(client.app, FastAPI)
    # Authentication reads the clock first and must see NOW; every later read is the query's now.
    calls = iter([NOW])
    client.app.state.clock = lambda: next(calls, now)
    return ids(client.get(url(pid), params={"overdue": flag}, headers=headers))


def test_120_issues_page_in_order_without_duplicates(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO issues (id, tenant_id, project_id, title, severity, assignee_id, "
                "source_kind, created_at) SELECT gen_random_uuid(), :t, :p, 'x', 'LOW', :u, "
                "'GENERAL', now() - (n / 10) * interval '1 second' FROM generate_series(1, 120) n"
            ),
            {"t": t, "p": pid, "u": uid},
        )
    seen: list[str] = []
    cursor: str | None = None
    pages = 0
    while True:
        params = {"limit": "50", **({"cursor": cursor} if cursor else {})}
        body = client.get(url(pid), params=params, headers=token(sub)).json()
        pages += 1
        seen += [i["id"] for i in body["items"]]
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert pages == 3
    assert len(seen) == len(set(seen)) == 120
    with db_engine.connect() as conn:
        expected: Any = conn.execute(
            text("SELECT id FROM issues WHERE project_id = :p ORDER BY created_at DESC, id DESC"),
            {"p": pid},
        ).scalars()
        assert seen == [str(i) for i in expected]


def test_cursor_bound_to_filters(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    for _ in range(3):
        seed(db_engine, t, pid, uid)
    first = client.get(url(pid), params={"limit": "1"}, headers=token(sub)).json()
    cursor = first["nextCursor"]
    assert cursor
    resp = client.get(
        url(pid), params={"limit": "1", "cursor": cursor, "severity": "LOW"}, headers=token(sub)
    )
    assert resp.status_code == 422
    assert resp.json()["code"] == "CURSOR_INVALID"
    ok = client.get(url(pid), params={"limit": "1", "cursor": cursor}, headers=token(sub))
    assert ok.status_code == 200


def test_list_etag_is_max_revision(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    seed(db_engine, t, pid, uid, revision=2)
    seed(db_engine, t, pid, uid, revision=5)
    resp = client.get(url(pid), headers=token(sub))
    assert resp.headers["ETag"] == make_etag("issue-list", str(pid), 5)


def test_get_issue_and_not_found_cases(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    iid = seed(db_engine, t, pid, uid, revision=3)
    resp = client.get(url(pid, iid), headers=token(sub))
    assert resp.status_code == 200
    assert resp.headers["ETag"] == make_etag("issue", str(iid), 3)
    conforms(client, "getIssue", resp)
    assert resp.json()["source"] == {"kind": "GENERAL"}

    other_project = project(db_engine, t)
    member(db_engine, t, other_project, uid, "VIEWER")
    assert client.get(url(other_project, iid), headers=token(sub)).status_code == 404
    assert client.get(url(pid, uuid.uuid4()), headers=token(sub)).status_code == 404
    assert client.get(url(pid, "not-a-uuid"), headers=token(sub)).status_code == 400

    t2, pid2, uid2, _ = setup(db_engine)
    foreign = seed(db_engine, t2, pid2, uid2)
    assert client.get(url(pid, foreign), headers=token(sub)).status_code == 404
    _, outsider = user(db_engine, t)
    assert client.get(url(pid, iid), headers=token(outsider)).status_code == 404
    assert client.get(url(pid), headers=token(outsider)).status_code == 404


def test_archived_project_is_readable(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    iid = seed(db_engine, t, pid, uid)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": pid})
    assert client.get(url(pid, iid), headers=token(sub)).status_code == 200
    assert client.get(url(pid), headers=token(sub)).status_code == 200


def test_open_issue_blocks_member_removal_until_closed(
    client: TestClient, db_engine: Engine
) -> None:
    t, pid, _, sub = manager_setup(db_engine)
    eng, _ = user(db_engine, t)
    member(db_engine, t, pid, eng, "ENGINEER")
    iid = seed(db_engine, t, pid, eng)
    seed(db_engine, t, pid, eng, status="CLOSED")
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
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE issues SET status = 'CLOSED' WHERE id = :i"), {"i": iid})
    resp = patch(
        client,
        pid,
        sub,
        [{"action": "REMOVE", "userId": str(eng), "reason": "r"}],
        etag_of(client, pid, sub),
    )
    assert resp.status_code == 200, resp.text


def test_issues_created_by_member_are_not_open_work(db_engine: Engine) -> None:
    t, pid, uid, _ = setup(db_engine)
    assignee, _ = user(db_engine, t)
    seed(db_engine, t, pid, assignee, created_by=uid)
    uow = SqlUnitOfWork(db_engine)
    with uow:
        work = uow.open_work.open_work(t, pid, uid)
    assert (work.open_issue_count, work.pending_approval_count) == (0, 0)


def test_migration_0013_roundtrip(pg_server: str) -> None:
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
    tables = text("SELECT count(*) FROM pg_tables WHERE tablename IN ('issues', 'issue_comments')")
    try:
        config = Config()
        config.set_main_option("script_location", str(MIGRATIONS_DIR))
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            assert conn.execute(tables).scalar_one() == 2
            command.downgrade(config, "0012")
            conn.commit()
            assert conn.execute(tables).scalar_one() == 0
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(tables).scalar_one() == 2
    finally:
        engine.dispose()


def test_get_and_list_return_viewpoint_only_when_set(client: TestClient, db_engine: Engine) -> None:
    from tests.test_issues_create import Model

    m = Model(db_engine)
    vid = m.viewpoint()
    with_vp = seed(
        db_engine,
        m.w.tenant,
        m.pid,
        m.assignee,
        source_kind="MODEL",
        source_binding_id=m.binding,
        viewpoint_id=vid,
    )
    without = seed(db_engine, m.w.tenant, m.pid, m.assignee)
    got = client.get(url(m.pid, with_vp), headers=token(m.sub))
    conforms(client, "getIssue", got)
    assert got.json()["viewpointId"] == str(vid)
    assert got.json()["source"] == {"kind": "MODEL", "bindingId": str(m.binding)}
    plain = client.get(url(m.pid, without), headers=token(m.sub))
    assert "viewpointId" not in plain.json()
    listed = client.get(url(m.pid), headers=token(m.sub))
    conforms(client, "listIssues", listed)
    by_id = {i["id"]: i for i in listed.json()["items"]}
    assert by_id[str(with_vp)]["viewpointId"] == str(vid)
    assert "viewpointId" not in by_id[str(without)]


def test_public_issue_includes_detail_fields(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    iid = seed(
        db_engine,
        t,
        pid,
        uid,
        description="why",
        severity="HIGH",
        due_date=date(2026, 12, 1),
        created_by=uid,
    )
    got = client.get(url(pid, iid), headers=token(sub))
    conforms(client, "getIssue", got)
    body = got.json()
    assert (body["description"], body["severity"], body["dueDate"]) == ("why", "HIGH", "2026-12-01")
    assert body["createdBy"] == str(uid)
    assert body["updatedAt"]
    listed = client.get(url(pid), headers=token(sub))
    conforms(client, "listIssues", listed)
    assert listed.json()["items"] == [body]
    bare = seed(db_engine, t, pid, uid)
    item = next(
        i for i in client.get(url(pid), headers=token(sub)).json()["items"] if i["id"] == str(bare)
    )
    assert item["dueDate"] is None
    assert item["createdBy"] is None


def test_created_by_filter_pages_each_once(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    other, _ = user(db_engine, t)
    mine = [seed(db_engine, t, pid, uid, created_by=uid) for _ in range(3)]
    seed(db_engine, t, pid, uid, created_by=other)
    seed(db_engine, t, pid, uid)
    seen: list[str] = []
    cursor = None
    for _ in range(3):
        params = {"limit": "1", "createdBy": str(uid), **({"cursor": cursor} if cursor else {})}
        body = client.get(url(pid), params=params, headers=token(sub)).json()
        seen += [i["id"] for i in body["items"]]
        cursor = body["nextCursor"]
    assert cursor is None
    assert sorted(seen) == sorted(str(i) for i in mine)


def test_awaiting_my_review(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    rid, rsub = user(db_engine, t)
    vid, vsub = user(db_engine, t)
    pid = project(db_engine, t)
    member(db_engine, t, pid, rid, "REVIEWER")
    member(db_engine, t, pid, vid, "VIEWER")
    pending = seed(db_engine, t, pid, vid, status="RESOLVED_PENDING_CHECK")
    seed(db_engine, t, pid, rid, status="RESOLVED_PENDING_CHECK")
    seed(db_engine, t, pid, vid, status="IN_PROGRESS")
    reviewer = client.get(url(pid), params={"awaitingMyReview": "true"}, headers=token(rsub))
    assert ids(reviewer) == {str(pending)}
    viewer = client.get(url(pid), params={"awaitingMyReview": "true"}, headers=token(vsub))
    assert viewer.status_code == 200
    assert viewer.json()["items"] == []
    off = client.get(url(pid), params={"awaitingMyReview": "false"}, headers=token(rsub))
    assert len(ids(off)) == 3


def test_new_filters_validate_and_bind_cursor(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    other, _ = user(db_engine, t)
    for params, path in [
        ({"createdBy": "x"}, "/query/createdBy"),
        ({"createdBy": "{" + str(uid) + "}"}, "/query/createdBy"),
        ({"awaitingMyReview": "yes"}, "/query/awaitingMyReview"),
    ]:
        resp = client.get(url(pid), params=params, headers=token(sub))
        assert resp.status_code == 422, params
        assert resp.json()["fieldErrors"][0]["path"] == path
    for _ in range(3):
        seed(db_engine, t, pid, uid, created_by=uid)
    first = client.get(
        url(pid), params={"limit": "1", "createdBy": str(uid)}, headers=token(sub)
    ).json()
    for changed in [{"createdBy": str(other)}, {"createdBy": str(uid), "awaitingMyReview": "true"}]:
        resp = client.get(
            url(pid),
            params={"limit": "1", "cursor": first["nextCursor"], **changed},
            headers=token(sub),
        )
        assert resp.json()["code"] == "CURSOR_INVALID"
    # false and absent share a cursor.
    ok = client.get(
        url(pid),
        params={
            "limit": "1",
            "cursor": first["nextCursor"],
            "createdBy": str(uid),
            "awaitingMyReview": "false",
        },
        headers=token(sub),
    )
    assert ok.status_code == 200


def test_source_kind_and_open_filters(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    m = seed(db_engine, t, pid, uid, source_kind="MODEL", status="OPEN")
    mc = seed(db_engine, t, pid, uid, source_kind="MODEL", status="CLOSED")
    g = seed(db_engine, t, pid, uid, source_kind="GENERAL", status="IN_PROGRESS")

    def get(**params: str) -> httpx.Response:
        resp: httpx.Response = client.get(url(pid), params=params, headers=token(sub))
        return resp

    assert ids(get(sourceKind="MODEL")) == {str(m), str(mc)}
    assert ids(get(open="true")) == {str(m), str(g)}
    assert ids(get(open="false")) == {str(mc)}
    assert ids(get(sourceKind="MODEL", open="true")) == {str(m)}
    assert ids(get(status="CLOSED", open="true")) == set()
    assert get(status="CLOSED", open="true").json()["nextCursor"] is None
    for params, path in [
        ({"sourceKind": "FOO"}, "/query/sourceKind"),
        ({"open": "maybe"}, "/query/open"),
    ]:
        resp = get(**params)
        assert resp.status_code == 422, params
        assert resp.json()["code"] == "VALIDATION_FAILED"
        assert resp.json()["fieldErrors"][0]["path"] == path

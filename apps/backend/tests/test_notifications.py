"""notify, getNotifications and ackNotification on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.notifications import notify
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, project, tenant, token, user

LIST = "/v2/me/notifications"


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def seed(
    engine: Engine, t: uuid.UUID, uid: uuid.UUID, pid: uuid.UUID, kind: str = "issue.assigned"
) -> uuid.UUID:
    nid = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO notifications (id, tenant_id, recipient_id, project_id, event_id, "
                "type) VALUES (:i, :t, :u, :p, :e, :k)"
            ),
            {"i": nid, "t": t, "u": uid, "p": pid, "e": uuid.uuid4(), "k": kind},
        )
    return nid


def setup(engine: Engine) -> tuple[uuid.UUID, uuid.UUID, str, uuid.UUID]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    return t, uid, sub, project(engine, t)


def ack(client: TestClient, sub: str, nid: object, key: uuid.UUID | None = None) -> httpx.Response:
    headers = {**token(sub), "Idempotency-Key": str(key or uuid.uuid4())}
    resp: httpx.Response = client.post(f"{LIST}/{nid}/read", headers=headers)
    return resp


def count(engine: Engine, query: str, **params: object) -> int:
    with engine.connect() as conn:
        return int(conn.execute(text(query), params).scalar_one())


def read_at(engine: Engine, nid: uuid.UUID) -> Any:
    with engine.connect() as conn:
        return conn.execute(
            text("SELECT read_at FROM notifications WHERE id = :i"), {"i": nid}
        ).scalar_one()


def test_notify_is_idempotent_per_recipient_event(db_engine: Engine) -> None:
    t, uid, _, pid = setup(db_engine)
    event = uuid.uuid4()
    uow = SqlUnitOfWork(db_engine)
    with uow:
        for _ in range(2):
            notify(uow, tenant_id=t, recipient_id=uid, project_id=pid, event_id=event, type="X")
    assert (
        count(db_engine, "SELECT count(*) FROM notifications WHERE recipient_id = :u", u=uid) == 1
    )


def test_notify_rolls_back_with_the_caller(db_engine: Engine) -> None:
    t, uid, _, pid = setup(db_engine)
    uow = SqlUnitOfWork(db_engine)
    with pytest.raises(RuntimeError), uow:
        notify(uow, tenant_id=t, recipient_id=uid, project_id=pid, event_id=uuid.uuid4(), type="X")
        raise RuntimeError("abort")
    assert count(db_engine, "SELECT count(*) FROM notifications") == 0


def test_list_is_scoped_to_the_caller(client: TestClient, db_engine: Engine) -> None:
    t, a, sub_a, pid = setup(db_engine)
    b, sub_b = user(db_engine, t)
    mine, theirs = seed(db_engine, t, a, pid), seed(db_engine, t, b, pid)
    resp = client.get(LIST, headers=token(sub_a))
    assert resp.status_code == 200
    conforms(client, "getNotifications", resp)
    assert [i["id"] for i in resp.json()["items"]] == [str(mine)]
    assert resp.json()["nextCursor"] is None
    other = client.get(LIST, headers=token(sub_b)).json()["items"]
    assert [i["id"] for i in other] == [str(theirs)]


def test_paging_120_rows_newest_first(client: TestClient, db_engine: Engine) -> None:
    t, uid, sub, pid = setup(db_engine)
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO notifications (id, tenant_id, recipient_id, project_id, event_id, "
                "type, created_at) SELECT gen_random_uuid(), :t, :u, :p, gen_random_uuid(), "
                "'issue.assigned', "
                "now() - (n / 10) * interval '1 second' FROM generate_series(1, 120) n"
            ),
            {"t": t, "u": uid, "p": pid},
        )
    ids: list[str] = []
    cursor: str | None = None
    pages = 0
    while True:
        params = {"limit": "50", **({"cursor": cursor} if cursor else {})}
        resp = client.get(LIST, params=params, headers=token(sub))
        assert resp.status_code == 200
        conforms(client, "getNotifications", resp)
        ids += [i["id"] for i in resp.json()["items"]]
        cursor = resp.json()["nextCursor"]
        pages += 1
        if cursor is None:
            break
    assert pages == 3 and len(ids) == len(set(ids)) == 120
    with db_engine.connect() as conn:
        expected = [
            str(r[0])
            for r in conn.execute(
                text(
                    "SELECT id FROM notifications WHERE recipient_id = :u "
                    "ORDER BY created_at DESC, id DESC"
                ),
                {"u": uid},
            )
        ]
    assert ids == expected


def test_cursor_is_bound_to_caller_and_filters(client: TestClient, db_engine: Engine) -> None:
    t, a, sub_a, pid = setup(db_engine)
    _, sub_b = user(db_engine, t)
    for _ in range(3):
        seed(db_engine, t, a, pid)
    cursor = client.get(LIST, params={"limit": "1"}, headers=token(sub_a)).json()["nextCursor"]
    assert cursor
    assert client.get(LIST, params={"cursor": cursor}, headers=token(sub_b)).status_code == 422
    other = client.get(LIST, params={"cursor": cursor, "status": "READ"}, headers=token(sub_a))
    assert other.status_code == 422 and other.json()["code"] == "CURSOR_INVALID"
    assert client.get(LIST, params={"cursor": "junk"}, headers=token(sub_a)).status_code == 422


def test_filters(client: TestClient, db_engine: Engine) -> None:
    t, uid, sub, pid = setup(db_engine)
    unread = seed(db_engine, t, uid, pid, "issue.assigned")
    done = seed(db_engine, t, uid, pid, "issue.commented")
    assert ack(client, sub, done).status_code == 200

    def ids(**params: str) -> list[str]:
        resp = client.get(LIST, params=params, headers=token(sub))
        assert resp.status_code == 200
        return [i["id"] for i in resp.json()["items"]]

    assert ids(status="UNREAD") == [str(unread)]
    assert ids(status="READ") == [str(done)]
    assert ids(q="commented") == [str(done)]
    assert ids(q="%") == []
    bad = client.get(LIST, params={"status": "ALL"}, headers=token(sub))
    assert bad.status_code == 422 and bad.json()["fieldErrors"][0]["path"] == "/query/status"
    assert client.get(LIST, params={"discipline": "ARCH"}, headers=token(sub)).status_code == 422
    assert client.get(LIST, params={"limit": "0"}, headers=token(sub)).status_code == 400


def test_ack_sets_read_at_once_and_audits(client: TestClient, db_engine: Engine) -> None:
    t, uid, sub, pid = setup(db_engine)
    nid = seed(db_engine, t, uid, pid)
    first = ack(client, sub, nid)
    assert first.status_code == 200
    conforms(client, "ackNotification", first)
    assert first.json()["readAt"] is not None and first.json()["id"] == str(nid)
    assert first.headers["ETag"] == make_etag("notification", str(nid), 2)
    assert read_at(db_engine, nid) is not None
    audit = "SELECT count(*) FROM audit_records WHERE action = 'ackNotification' AND entity_id = :n"
    assert count(db_engine, audit, n=nid) == 1
    second = ack(client, sub, nid)
    assert second.status_code == 200 and second.json()["readAt"] == first.json()["readAt"]
    assert count(db_engine, audit, n=nid) == 1


def test_ack_replay_returns_stored_response(client: TestClient, db_engine: Engine) -> None:
    t, uid, sub, pid = setup(db_engine)
    nid = seed(db_engine, t, uid, pid)
    key = uuid.uuid4()
    first, replay = ack(client, sub, nid, key), ack(client, sub, nid, key)
    assert replay.status_code == 200 and replay.json() == first.json()
    assert replay.headers["ETag"] == first.headers["ETag"]


def test_ack_foreign_unknown_and_cross_tenant_are_identical_404(
    client: TestClient, db_engine: Engine
) -> None:
    t, a, _, pid = setup(db_engine)
    _, sub_b = user(db_engine, t)
    t2 = tenant(db_engine)
    c, _ = user(db_engine, t2)
    nid = seed(db_engine, t, a, pid)
    foreign = seed(db_engine, t2, c, project(db_engine, t2))
    responses = [ack(client, sub_b, n) for n in (nid, uuid.uuid4(), foreign)]
    assert {r.status_code for r in responses} == {404}
    conforms(client, "ackNotification", responses[0])
    bodies = [{k: v for k, v in r.json().items() if k != "correlationId"} for r in responses]
    assert bodies[0] == bodies[1] == bodies[2] and bodies[0]["code"] == "NOT_FOUND"
    assert read_at(db_engine, nid) is None


def test_ack_malformed_id_is_400(client: TestClient, db_engine: Engine) -> None:
    _, _, sub, _ = setup(db_engine)
    resp = ack(client, sub, "not-a-uuid")
    assert resp.status_code == 400
    assert resp.json()["fieldErrors"][0]["path"] == "/path/notificationId"


def test_ack_requires_idempotency_key_and_ignores_if_match(
    client: TestClient, db_engine: Engine
) -> None:
    t, uid, sub, pid = setup(db_engine)
    nid = seed(db_engine, t, uid, pid)
    assert client.post(f"{LIST}/{nid}/read", headers=token(sub)).status_code == 400
    assert read_at(db_engine, nid) is None
    headers = {**token(sub), "Idempotency-Key": str(uuid.uuid4()), "If-Match": '"stale"'}
    assert client.post(f"{LIST}/{nid}/read", headers=headers).status_code == 200


def test_ack_key_reused_for_another_notification_is_409(
    client: TestClient, db_engine: Engine
) -> None:
    t, uid, sub, pid = setup(db_engine)
    first, second = seed(db_engine, t, uid, pid), seed(db_engine, t, uid, pid)
    key = uuid.uuid4()
    assert ack(client, sub, first, key).status_code == 200
    reused = ack(client, sub, second, key)
    assert reused.status_code == 409 and reused.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert read_at(db_engine, second) is None


def test_concurrent_acks_return_the_same_read_at(client: TestClient, db_engine: Engine) -> None:
    t, uid, sub, pid = setup(db_engine)
    nid = seed(db_engine, t, uid, pid)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: ack(client, sub, nid), range(2)))
    assert [r.status_code for r in results] == [200, 200]
    assert results[0].json()["readAt"] == results[1].json()["readAt"]
    audit = "SELECT count(*) FROM audit_records WHERE action = 'ackNotification' AND entity_id = :n"
    assert count(db_engine, audit, n=nid) == 1


def test_works_after_losing_project_membership(client: TestClient, db_engine: Engine) -> None:
    t, uid, sub, pid = setup(db_engine)  # no membership at all
    nid = seed(db_engine, t, uid, pid)
    assert [i["id"] for i in client.get(LIST, headers=token(sub)).json()["items"]] == [str(nid)]
    assert ack(client, sub, nid).status_code == 200


def test_migration_0012_roundtrip(pg_server: str) -> None:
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
    table = text("SELECT 1 FROM pg_indexes WHERE indexname = 'ix_notifications_inbox'")
    try:
        config = Config()
        config.set_main_option("script_location", str(MIGRATIONS_DIR))
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            assert conn.execute(table).first()
            command.downgrade(config, "0011")
            conn.commit()
            assert not conn.execute(table).first()
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(table).first()
    finally:
        engine.dispose()

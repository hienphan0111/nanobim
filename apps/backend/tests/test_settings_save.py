"""saveSettings through a real PostgreSQL."""

from __future__ import annotations

import json
import threading
import time
import uuid
from typing import Any

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine, text

from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.settings import save_settings
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.domain.provider_credentials import format_ref
from nanobim_backend.infra.credential_cipher import AesGcmCredentialCipher
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, member, tenant, token, user
from tests.test_projects_read import app_client, check, make_project
from tests.test_settings_get import scope

__all__ = ["app_client"]

ADMIN = {"realm_access": {"roles": ["nanobim-org-admin"]}}


def save(
    client: TestClient,
    sub: str,
    sid: uuid.UUID,
    kind: str,
    values: list[dict[str, Any]],
    revision: int | None = 1,
    key: uuid.UUID | None = None,
    claims: dict[str, Any] | None = None,
    refs: list[str] | None = None,
) -> Response:
    headers = {**token(sub, claims=claims), "Idempotency-Key": str(key or uuid.uuid4())}
    if revision is not None:
        headers["If-Match"] = make_etag("settings", str(sid), revision)
    body = {"scope": kind, "values": values, "credentialRefs": refs or []}
    resp: Response = client.patch(f"/v2/settings/{sid}", json=body, headers=headers)
    return resp


def count(engine: Engine, sql: str, **params: object) -> int:
    with engine.begin() as conn:
        return int(conn.execute(text(sql), params).scalar_one())


def audits(engine: Engine, sid: uuid.UUID) -> int:
    return count(
        engine,
        "SELECT count(*) FROM audit_records WHERE action = 'saveSettings' AND entity_id = :s",
        s=sid,
    )


def test_owner_saves_user_scope(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid)
    resp = save(app_client, sub, sid, "USER", [{"key": "ui.density", "value": "COMPACT"}])
    assert resp.status_code == 200
    check(app_client, resp, "saveSettings")
    assert resp.json()["revision"] == 2
    assert resp.headers["ETag"] == make_etag("settings", str(sid), 2)
    got = app_client.get(f"/v2/settings/{sid}", headers=token(sub))
    assert got.json()["values"] == [{"key": "ui.density", "value": "COMPACT", "origin": "USER"}]
    assert audits(db_engine, sid) == 1
    assert (
        count(
            db_engine,
            "SELECT count(*) FROM audit_records WHERE entity_id = :s AND project_id IS NULL "
            "AND entity_revision = 2 AND reason NOT LIKE '%COMPACT%'",
            s=sid,
        )
        == 1
    )


def test_null_removes_and_revision_bumps_without_change(
    app_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid)
    save(app_client, sub, sid, "USER", [{"key": "ui.theme", "value": "dark"}])
    resp = save(app_client, sub, sid, "USER", [{"key": "ui.theme", "value": "dark"}], revision=2)
    assert resp.status_code == 200 and resp.json()["revision"] == 3
    resp = save(app_client, sub, sid, "USER", [{"key": "ui.theme", "value": None}], revision=3)
    assert resp.json()["values"] == [] and resp.json()["revision"] == 4


def test_stale_and_missing_if_match(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid)
    values = [{"key": "ui.theme", "value": "dark"}]
    stale = save(app_client, sub, sid, "USER", values, revision=7)
    assert stale.status_code == 409
    assert stale.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert stale.json()["details"]["currentRevision"] == 1
    assert save(app_client, sub, sid, "USER", values, revision=None).status_code == 428
    assert audits(db_engine, sid) == 0
    got = app_client.get(f"/v2/settings/{sid}", headers=token(sub)).json()
    assert got["revision"] == 1 and got["values"] == []


def test_concurrent_saves_one_wins(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid)
    codes: list[int] = []

    def run(theme: str) -> None:
        codes.append(
            save(app_client, sub, sid, "USER", [{"key": "ui.theme", "value": theme}]).status_code
        )

    threads = [threading.Thread(target=run, args=(n,)) for n in ("a", "b")]
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    assert sorted(codes) == [200, 409]
    assert audits(db_engine, sid) == 1


def test_idempotent_replay_and_conflict(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid)
    key = uuid.uuid4()
    values = [{"key": "ui.theme", "value": "dark"}]
    first = save(app_client, sub, sid, "USER", values, key=key)
    replay = save(app_client, sub, sid, "USER", values, key=key)
    assert first.status_code == replay.status_code == 200
    assert replay.json() == first.json() and replay.json()["revision"] == 2
    assert audits(db_engine, sid) == 1
    other = save(app_client, sub, sid, "USER", [{"key": "ui.theme", "value": "light"}], key=key)
    assert other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_authorization_matrix(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    _, other_sub = user(db_engine, t)
    user_scope = scope(db_engine, t, "USER", uid)
    tenant_scope = scope(db_engine, t, "TENANT", t)
    values = [{"key": "provider.kind", "value": "openai"}]
    assert save(app_client, sub, tenant_scope, "TENANT", values).status_code == 403
    assert save(app_client, sub, tenant_scope, "TENANT", values, claims=ADMIN).status_code == 200
    theme = [{"key": "ui.theme", "value": "x"}]
    assert save(app_client, other_sub, user_scope, "USER", theme).status_code == 404
    assert save(app_client, sub, uuid.uuid4(), "USER", theme).status_code == 404
    assert count(db_engine, "SELECT count(*) FROM audit_records WHERE project_id IS NULL") == 1


def test_project_scope(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    pid = make_project(db_engine, t, "P")
    sid = scope(db_engine, t, "PROJECT", pid)
    viewer, viewer_sub = user(db_engine, t)
    manager, manager_sub = user(db_engine, t)
    _, outsider_sub = user(db_engine, t)
    member(db_engine, t, pid, viewer, "VIEWER")
    member(db_engine, t, pid, manager, "PROJECT_MANAGER")
    assert save(app_client, viewer_sub, sid, "PROJECT", []).status_code == 403
    assert save(app_client, outsider_sub, sid, "PROJECT", []).status_code == 404
    ok = save(app_client, manager_sub, sid, "PROJECT", [])
    assert ok.status_code == 200 and ok.json()["revision"] == 2
    assert (
        count(
            db_engine,
            "SELECT count(*) FROM audit_records WHERE entity_id = :s AND project_id = :p",
            s=sid,
            p=pid,
        )
        == 1
    )
    bad = save(app_client, manager_sub, sid, "PROJECT", [{"key": "ui.theme", "value": "x"}], 2)
    assert bad.status_code == 422


def test_archived_project_rejects_write(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    pid = make_project(db_engine, t, "ARCH", archived=True)
    sid = scope(db_engine, t, "PROJECT", pid)
    manager, sub = user(db_engine, t)
    member(db_engine, t, pid, manager, "PROJECT_MANAGER")
    resp = save(app_client, sub, sid, "PROJECT", [])
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"


def test_authorization_is_rechecked_under_the_lock(db_engine: Engine) -> None:
    t = tenant(db_engine)
    pid = make_project(db_engine, t, "REV")
    sid = scope(db_engine, t, "PROJECT", pid)
    uid, sub = user(db_engine, t)
    member(db_engine, t, pid, uid, "PROJECT_MANAGER", active=False)
    caller = Principal(ISSUER, sub, None, NOW)
    with pytest.raises(AppError) as denied, SqlUnitOfWork(db_engine) as uow:
        save_settings(
            uow,
            caller,
            sid,
            make_etag("settings", str(sid), 1),
            "PROJECT",
            [],
            [],
            uuid.uuid4(),
        )
    assert denied.value.status == 404


@pytest.mark.parametrize(
    ("kind", "values", "refs", "expected"),
    [
        ("USER", [{"key": "nope", "value": 1}], None, ("/values/0/key", "additionalProperties")),
        (
            "USER",
            [{"key": "ui.theme", "value": "a"}, {"key": "ui.theme", "value": "b"}],
            None,
            ("/values/1/key", "invalid"),
        ),
        ("USER", [{"key": "ui.density", "value": 5}], None, ("/values/0/value", "type")),
        ("TENANT", [], None, ("/scope", "invalid")),
        ("DEVICE", [], None, ("/scope", "invalid")),
        ("USER", [], ["ref"], ("/credentialRefs", "invalid")),
        (
            "USER",
            [{"key": "ui.theme", "value": "eyJhbGciOi.x.y"}],
            None,
            ("/values/0/value", "invalid"),
        ),
    ],
)
def test_rejected_bodies_write_nothing_and_never_echo(
    app_client: TestClient,
    db_engine: Engine,
    kind: str,
    values: list[dict[str, Any]],
    refs: list[str] | None,
    expected: tuple[str, str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid)
    resp = save(app_client, sub, sid, kind, values, refs=refs)
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == "VALIDATION_FAILED"
    assert [(e["path"], e["code"]) for e in resp.json()["fieldErrors"]] == [expected]
    assert "eyJhbGciOi" not in resp.text and "eyJhbGciOi" not in caplog.text
    assert audits(db_engine, sid) == 0
    assert app_client.get(f"/v2/settings/{sid}", headers=token(sub)).json()["revision"] == 1


def test_base_url_with_userinfo_not_echoed(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    resp = save(
        app_client,
        sub,
        sid,
        "TENANT",
        [{"key": "provider.baseUrl", "value": "https://u:p@host"}],
        claims=ADMIN,
    )
    assert resp.status_code == 422
    assert resp.json()["fieldErrors"][0]["path"] == "/values/0/value"
    assert "u:p" not in resp.text


def test_revocation_committed_while_save_waits_on_project_lock(db_engine: Engine) -> None:
    t = tenant(db_engine)
    pid = make_project(db_engine, t, "RACE")
    sid = scope(db_engine, t, "PROJECT", pid)
    uid, sub = user(db_engine, t)
    member(db_engine, t, pid, uid, "PROJECT_MANAGER")
    caller = Principal(ISSUER, sub, None, NOW)
    outcome: list[int] = []

    def run() -> None:
        try:
            with SqlUnitOfWork(db_engine) as uow:
                save_settings(
                    uow, caller, sid, make_etag("settings", str(sid), 1), "PROJECT", [], [], "c"
                )
            outcome.append(200)
        except AppError as err:
            outcome.append(err.status)

    with db_engine.connect() as revoker:
        # The revoker holds the project lock and an uncommitted revocation.
        revoker.execute(text("SELECT 1 FROM projects WHERE id = :p FOR UPDATE"), {"p": pid})
        revoker.execute(
            text("UPDATE project_memberships SET active = false WHERE project_id = :p"),
            {"p": pid},
        )
        saver = threading.Thread(target=run)
        saver.start()
        # Wait until the save is blocked on the project lock, then commit the revocation.
        with db_engine.connect() as probe:
            while not probe.execute(
                text("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock'")
            ).scalar_one():
                saver.join(0.01)
        revoker.commit()
        saver.join()
    assert outcome in ([403], [404])
    assert count(db_engine, "SELECT revision FROM settings_scopes WHERE id = :s", s=sid) == 1
    assert audits(db_engine, sid) == 0


def test_huge_integer_is_422_not_500(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    sid = scope(db_engine, t, "USER", uid)
    resp = save(app_client, sub, sid, "USER", [{"key": "ui.panelRatio", "value": 10**400}])
    assert resp.status_code == 422, resp.text
    assert [(e["path"], e["code"]) for e in resp.json()["fieldErrors"]] == [
        ("/values/0/value", "maximum")
    ]


CIPHER = AesGcmCredentialCipher(bytes(range(32)), "k1")
KEY = "sk-ant-very-secret"
PROVIDER = {"key": "provider.kind", "value": "anthropic"}


def put_cred(engine: Engine, tid: uuid.UUID, kind: str = "anthropic") -> str:
    uid, _ = user(engine, tid)
    with SqlUnitOfWork(engine, CIPHER) as uow:
        row = uow.provider_credentials.insert(tid, kind, KEY, uid, NOW)
    return format_ref(row.id)


def cred_row(engine: Engine, ref: str) -> Any:
    with engine.connect() as conn:
        return conn.execute(
            text("SELECT * FROM provider_credentials WHERE id = :i"), {"i": ref[len("cred_") :]}
        ).one()


def tenant_save(
    client: TestClient,
    engine: Engine,
    sid: uuid.UUID,
    sub: str,
    refs: list[str],
    values: list[dict[str, Any]] | None = None,
    revision: int = 1,
) -> Response:
    vals = [PROVIDER] if values is None else values
    return save(client, sub, sid, "TENANT", vals, revision, claims=ADMIN, refs=refs)


def test_tenant_attaches_ref_and_reads_it_back(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    ref = put_cred(db_engine, t)
    resp = tenant_save(app_client, db_engine, sid, sub, [ref])
    assert resp.status_code == 200, resp.text
    check(app_client, resp, "saveSettings")
    assert resp.json()["credentialRefs"] == [ref]
    got = app_client.get(f"/v2/settings/{sid}", headers=token(sub))
    assert got.json()["credentialRefs"] == [ref]
    check(app_client, got, "getSettings")
    reason = count(
        db_engine,
        "SELECT count(*) FROM audit_records WHERE entity_id = :s AND reason LIKE :r "
        "AND reason NOT LIKE '%sk-%'",
        s=sid,
        r=f"keys: provider.kind; credentialRefs: {ref}",
    )
    assert reason == 1
    # Re-saving the same set keeps it attached and untouched.
    again = tenant_save(app_client, db_engine, sid, sub, [ref], [], revision=2)
    assert again.status_code == 200 and again.json()["revision"] == 3
    assert cred_row(db_engine, ref).deleted_at is None
    assert again.json()["credentialRefs"] == [ref]


@pytest.mark.parametrize("bad", ["cred_x", "abc"])
def test_malformed_ref_is_rejected(app_client: TestClient, db_engine: Engine, bad: str) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    resp = tenant_save(app_client, db_engine, sid, sub, [bad])
    assert resp.status_code == 422 and resp.json()["code"] == "CREDENTIAL_REF_INVALID"
    assert resp.json()["fieldErrors"][0]["path"] == "/credentialRefs/0"
    # The random correlation id may contain the ref by chance; every other field must not.
    rest = {k: v for k, v in resp.json().items() if k != "correlationId"}
    assert bad not in json.dumps(rest, ensure_ascii=False).replace('"path"', "")


def test_unknown_and_foreign_refs_are_indistinguishable(
    app_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    other = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    foreign = put_cred(db_engine, other)
    unknown = format_ref(uuid.uuid4())
    bodies = []
    for ref in (foreign, unknown):
        resp = tenant_save(app_client, db_engine, sid, sub, [ref])
        assert resp.status_code == 422 and resp.json()["code"] == "CREDENTIAL_REF_INVALID"
        assert resp.json()["fieldErrors"][0]["path"] == "/credentialRefs/0"
        check(app_client, resp, "saveSettings")
        body = resp.json()
        body.pop("correlationId")
        bodies.append(body)
    assert bodies[0] == bodies[1]
    assert cred_row(db_engine, foreign).deleted_at is None


@pytest.mark.parametrize(
    ("kind", "values", "two", "path"),
    [
        ("anthropic", [PROVIDER], True, "/credentialRefs/1"),
        ("openai", [PROVIDER], False, "/credentialRefs/0"),
        ("anthropic", [{"key": "provider.kind", "value": None}], False, "/credentialRefs/0"),
    ],
)
def test_count_and_kind_rules(
    app_client: TestClient,
    db_engine: Engine,
    kind: str,
    values: list[dict[str, Any]],
    two: bool,
    path: str,
) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    ref = put_cred(db_engine, t, kind)
    refs = [ref, ref] if two else [ref]
    resp = tenant_save(app_client, db_engine, sid, sub, refs, values)
    assert resp.status_code == 422 and resp.json()["code"] == "CREDENTIAL_REF_INVALID"
    assert resp.json()["fieldErrors"][0]["path"] == path
    assert cred_row(db_engine, ref).deleted_at is None


def test_project_scope_rejects_refs_and_reads_none(
    app_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    pid = make_project(db_engine, t, "REFS")
    sid = scope(db_engine, t, "PROJECT", pid)
    manager, sub = user(db_engine, t)
    member(db_engine, t, pid, manager, "PROJECT_MANAGER")
    ref = put_cred(db_engine, t)
    resp = save(app_client, sub, sid, "PROJECT", [], refs=[ref])
    assert resp.status_code == 422 and resp.json()["code"] == "VALIDATION_FAILED"
    assert [e["path"] for e in resp.json()["fieldErrors"]] == ["/credentialRefs"]
    assert cred_row(db_engine, ref).settings_scope_id is None
    assert app_client.get(f"/v2/settings/{sid}", headers=token(sub)).json()["credentialRefs"] == []


def test_value_problems_take_precedence(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    resp = tenant_save(app_client, db_engine, sid, sub, ["cred_x"], [{"key": "nope", "value": 1}])
    assert resp.status_code == 422 and resp.json()["code"] == "VALIDATION_FAILED"


def test_rotation_deletes_old_secret_and_failed_save_rolls_back(
    app_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    a, b = put_cred(db_engine, t), put_cred(db_engine, t)
    assert tenant_save(app_client, db_engine, sid, sub, [a]).status_code == 200
    # Failed saves leave A attached and alive.
    stale = tenant_save(app_client, db_engine, sid, sub, [b], [], revision=1)
    assert stale.status_code == 409
    bad = tenant_save(app_client, db_engine, sid, sub, ["cred_x"], [], revision=2)
    assert bad.status_code == 422
    assert cred_row(db_engine, a).deleted_at is None and cred_row(db_engine, a).ciphertext
    assert tenant_save(app_client, db_engine, sid, sub, [b], [], revision=2).status_code == 200
    row = cred_row(db_engine, a)
    assert row.deleted_at is not None and row.ciphertext is None and row.nonce is None
    with SqlUnitOfWork(db_engine, CIPHER) as uow:
        assert uow.provider_credentials.reveal(t, a) is None
    assert tenant_save(app_client, db_engine, sid, sub, [a], [], revision=3).status_code == 422
    # Saving [] detaches and deletes B.
    cleared = tenant_save(app_client, db_engine, sid, sub, [], [], revision=3)
    assert cleared.status_code == 200 and cleared.json()["credentialRefs"] == []
    assert cred_row(db_engine, b).deleted_at is not None


def test_non_admin_cannot_change_credentials(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    ref = put_cred(db_engine, t)
    resp = save(app_client, sub, sid, "TENANT", [PROVIDER], refs=[ref])
    assert resp.status_code == 403
    assert cred_row(db_engine, ref).settings_scope_id is None


def test_lock_order_scope_row_before_credential_rows(
    app_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    ref = put_cred(db_engine, t)
    cid = ref[len("cred_") :]
    outcome: list[int] = []

    def run() -> None:
        outcome.append(tenant_save(app_client, db_engine, sid, sub, [ref]).status_code)

    with db_engine.connect() as holder:
        holder.execute(text("SELECT 1 FROM settings_scopes WHERE id = :s FOR UPDATE"), {"s": sid})
        saver = threading.Thread(target=run)
        saver.start()
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        deadline = time.monotonic() + 10
        # Autocommit: pg_stat_activity is snapshotted once per transaction.
        with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as probe:
            while True:
                blocked: int = probe.execute(
                    text(
                        "SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() "
                        "AND :h = ANY(pg_blocking_pids(pid))"
                    ),
                    {"h": holder_pid},
                ).scalar_one()
                if blocked:
                    break
                assert time.monotonic() < deadline, "save never blocked on the scope row"
                saver.join(0.01)
        # The save has not locked the credential row yet.
        with db_engine.connect() as third:
            third.execute(
                text("SELECT 1 FROM provider_credentials WHERE id = :i FOR UPDATE NOWAIT"),
                {"i": cid},
            )
            third.rollback()
        holder.rollback()
        saver.join(10)
    assert outcome == [200]

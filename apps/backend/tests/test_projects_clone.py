"""cloneProject on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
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
from tests.test_authorization import (
    ADMIN_CLAIMS,
    ISSUER,
    NOW,
    Keys,
    member,
    project,
    tenant,
    token,
    user,
)
from tests.test_models_bind import World, bind
from tests.test_models_list import conforms as list_conforms


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


class Src:
    """A source project in its own tenant; the caller is an org admin unless told otherwise."""

    def __init__(
        self,
        client: TestClient,
        engine: Engine,
        role: str | None = "PROJECT_MANAGER",
        admin: bool = True,
        archived: bool = False,
    ) -> None:
        self.client, self.engine = client, engine
        self.tenant = tenant(engine)
        self.uid, sub = user(engine, self.tenant)
        self.pid = project(engine, self.tenant, archived=archived)
        self.q("UPDATE projects SET owner_id = :o WHERE id = :p", o=self.uid, p=self.pid)
        if role is not None:
            member(engine, self.tenant, self.pid, self.uid, role)
        self.headers = token(sub, claims=ADMIN_CLAIMS if admin else None)

    def etag(self) -> str:
        resp = self.client.get(f"/v2/projects/{self.pid}", headers=self.headers)
        return str(resp.headers["ETag"])

    def clone(self, etag: str | None = "", key: str | None = None, **over: Any) -> httpx.Response:
        payload = {
            "newCode": "CL-1",
            "newName": "Copy",
            "copyConfig": False,
            "copyTemplates": False,
            **over,
        }
        headers = {**self.headers, "Idempotency-Key": key or str(uuid.uuid4())}
        if etag is not None:
            headers["If-Match"] = etag or self.etag()
        resp: httpx.Response = self.client.post(
            f"/v2/projects/{self.pid}/clone", json=payload, headers=headers
        )
        return resp

    def q(self, sql: str, **params: Any) -> list[Any]:
        with self.engine.begin() as conn:
            result = conn.execute(text(sql), params)
            return list(result) if result.returns_rows else []

    def projects(self) -> int:
        sql = "SELECT count(*) FROM projects WHERE tenant_id = :t"
        return int(self.q(sql, t=self.tenant)[0][0])

    def audits(self) -> int:
        sql = "SELECT count(*) FROM audit_records WHERE action = 'cloneProject'"
        return int(self.q(sql)[0][0])


def test_clone_returns_project_and_matches_get(client: TestClient, db_engine: Engine) -> None:
    s = Src(client, db_engine)
    s.q(
        "UPDATE projects SET phase = 'P1', start_date = '2026-01-01', end_date = '2026-03-01', "
        "timezone = 'Asia/Ho_Chi_Minh' WHERE id = :p",
        p=s.pid,
    )
    resp = s.clone(newCode="  CL-1  ", newName="Copy")
    assert resp.status_code == 201
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "cloneProject", resp)
    body = resp.json()
    assert body["code"] == "CL-1" and body["name"] == "Copy"
    assert body["mode"] == "DESIGN" and body["phase"] == "P1"
    assert body["timezone"] == "Asia/Ho_Chi_Minh"
    assert body["startDate"] == "2026-01-01" and body["endDate"] == "2026-03-01"
    assert body["archived"] is False and body["revision"] == 1
    got = client.get(f"/v2/projects/{body['id']}", headers=s.headers)
    assert got.json() == body and got.headers["ETag"] == resp.headers["ETag"]
    members = s.q(
        "SELECT user_id, roles, active FROM project_memberships WHERE project_id = :p",
        p=body["id"],
    )
    assert [(m[0], list(m[1]), m[2]) for m in members] == [(s.uid, ["PROJECT_MANAGER"], True)]
    audit = s.q("SELECT reason, entity_revision FROM audit_records WHERE action = 'cloneProject'")
    assert [tuple(a) for a in audit] == [
        (f"source={s.pid}; copyConfig=false; copyTemplates=false; templatesCopied=0", 1)
    ]


def test_copy_config_copies_values(client: TestClient, db_engine: Engine) -> None:
    s = Src(client, db_engine)
    s.q(
        "UPDATE settings_scopes SET values = CAST(:v AS jsonb) "
        "WHERE kind = 'PROJECT' AND owner_id = :p",
        v='{"a": 1, "b": {"c": true}}',
        p=s.pid,
    )
    copied = s.clone(newCode="C1", copyConfig=True, copyTemplates=True)
    plain = s.clone(newCode="C2", copyConfig=False)
    assert (copied.status_code, plain.status_code) == (201, 201)
    scope = "SELECT values FROM settings_scopes WHERE id = :i"
    assert s.q(scope, i=copied.json()["settingsScopeId"])[0][0] == {"a": 1, "b": {"c": True}}
    assert s.q(scope, i=plain.json()["settingsScopeId"])[0][0] == {}
    reason = s.q(
        "SELECT reason FROM audit_records WHERE action = 'cloneProject' AND entity_id = :e",
        e=copied.json()["id"],
    )[0][0]
    assert reason.endswith("copyConfig=true; copyTemplates=true; templatesCopied=0")


def test_owner_falls_back_to_caller_when_source_owner_is_not_active(
    client: TestClient, db_engine: Engine
) -> None:
    s = Src(client, db_engine)
    other, _ = user(db_engine, s.tenant)
    s.q("UPDATE projects SET owner_id = :o WHERE id = :p", o=other, p=s.pid)
    assert s.clone(newCode="O1").json()["ownerId"] == str(other)
    s.q("UPDATE users SET active = false WHERE id = :u", u=other)
    assert s.clone(newCode="O2").json()["ownerId"] == str(s.uid)


def test_duplicate_code_any_case_is_409_and_writes_nothing(
    client: TestClient, db_engine: Engine
) -> None:
    s = Src(client, db_engine)
    assert s.clone(newCode="Dup").status_code == 201
    before = (s.projects(), s.audits())
    resp = s.clone(newCode="dUP")
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_CODE_CONFLICT"
    assert (s.projects(), s.audits()) == before


def test_blank_fields_are_422(client: TestClient, db_engine: Engine) -> None:
    s = Src(client, db_engine)
    code = s.clone(newCode="   ")
    name = s.clone(newName="   ")
    assert code.status_code == 422 and name.status_code == 422
    assert code.json()["fieldErrors"][0]["path"] == "/body/newCode"
    assert name.json()["fieldErrors"][0]["path"] == "/body/newName"
    assert s.projects() == 1 and s.audits() == 0


@pytest.mark.parametrize(
    ("role", "admin", "status"),
    [("PROJECT_MANAGER", False, 403), (None, True, 404), ("VIEWER", True, 403)],
)
def test_denials_write_nothing(
    client: TestClient, db_engine: Engine, role: str | None, admin: bool, status: int
) -> None:
    s = Src(client, db_engine, role=role, admin=admin)
    assert s.clone(etag='"any"').status_code == status
    assert s.projects() == 1 and s.audits() == 0


def test_if_match_missing_and_stale(client: TestClient, db_engine: Engine) -> None:
    s = Src(client, db_engine)
    assert s.clone(etag=None).status_code == 428
    stale = s.etag()
    s.q("UPDATE projects SET revision = revision + 1 WHERE id = :p", p=s.pid)
    resp = s.clone(etag=stale)
    assert resp.status_code == 409
    assert resp.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert resp.json()["details"] == {"currentRevision": 2}
    assert s.projects() == 1 and s.audits() == 0


def test_archived_source_clones_to_active_project(client: TestClient, db_engine: Engine) -> None:
    s = Src(client, db_engine, archived=True)
    resp = s.clone()
    assert resp.status_code == 201 and resp.json()["archived"] is False


def test_idempotent_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    s = Src(client, db_engine)
    key = str(uuid.uuid4())
    etag = s.etag()
    first = s.clone(etag=etag, key=key)
    again = s.clone(etag=etag, key=key)
    assert (first.status_code, again.status_code) == (201, 201)
    assert again.json() == first.json() and s.projects() == 2
    other = s.clone(etag=etag, key=key, newName="Other")
    assert other.status_code == 409 and other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def _blocked(engine: Engine, n: int) -> bool:
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        count: Any = conn.execute(
            text(
                "SELECT count(*) FROM pg_stat_activity "
                "WHERE cardinality(pg_blocking_pids(pid)) > 0 AND pid <> pg_backend_pid()"
            )
        ).scalar_one()
    return int(count) >= n


def test_concurrent_clones_with_same_code_yield_one_winner(
    client: TestClient, db_engine: Engine
) -> None:
    s = Src(client, db_engine)
    etag = s.etag()
    with ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(s.clone, etag) for _ in range(2)]
        results = [f.result(timeout=30) for f in futures]
    assert sorted(r.status_code for r in results) == [201, 409]
    loser = next(r for r in results if r.status_code == 409)
    assert loser.json()["code"] == "PROJECT_CODE_CONFLICT"
    assert s.projects() == 2


def test_archive_waits_for_the_clone_to_commit(client: TestClient, db_engine: Engine) -> None:
    """The clone holds the source FOR SHARE and then blocks on the source settings scope held
    by this test; an archive of the source must queue behind the clone (pg_blocking_pids)."""
    s = Src(client, db_engine)
    etag = s.etag()
    with db_engine.connect() as holder:
        holder.execute(
            text(
                "SELECT 1 FROM settings_scopes WHERE kind = 'PROJECT' AND owner_id = :p FOR UPDATE"
            ),
            {"p": s.pid},
        )
        with ThreadPoolExecutor(2) as pool:
            cloning = pool.submit(s.clone, etag, None, copyConfig=True)
            deadline = time.monotonic() + 15
            while not _blocked(db_engine, 1):
                assert time.monotonic() < deadline, "clone never blocked"
            archiving = pool.submit(
                client.post,
                f"/v2/projects/{s.pid}/archive",
                json={"reason": "x"},
                headers={**s.headers, "Idempotency-Key": str(uuid.uuid4()), "If-Match": etag},
            )
            while not _blocked(db_engine, 2):
                assert time.monotonic() < deadline, "archive never blocked on the clone"
            assert not cloning.done() and not archiving.done()
            holder.commit()
            assert cloning.result(timeout=30).status_code == 201
            assert archiving.result(timeout=30).status_code == 200
    assert s.projects() == 2


def test_caller_deactivated_while_clone_waits_is_refused(
    client: TestClient, db_engine: Engine
) -> None:
    s = Src(client, db_engine)
    etag = s.etag()
    with db_engine.connect() as revoker:
        revoker.execute(text("UPDATE users SET active = false WHERE id = :u"), {"u": s.uid})
        with ThreadPoolExecutor(1) as pool:
            cloning = pool.submit(s.clone, etag)
            deadline = time.monotonic() + 15
            while not _blocked(db_engine, 1):
                assert time.monotonic() < deadline, "clone never blocked on the caller"
            assert not cloning.done()
            revoker.commit()
            resp = cloning.result(timeout=30)
    assert resp.status_code in (401, 404)
    assert s.projects() == 1 and s.audits() == 0


def test_clone_and_save_settings_do_not_deadlock(client: TestClient, db_engine: Engine) -> None:
    """This test holds the source project FOR SHARE, so saveSettings queues on the project row.
    The clone shares that row and then takes the scope. If saveSettings locked the scope before
    the project, the clone would wait on the scope and the save on the clone: a deadlock."""
    s = Src(client, db_engine)
    etag = s.etag()
    sid = s.q("SELECT id FROM settings_scopes WHERE kind = 'PROJECT' AND owner_id = :p", p=s.pid)[
        0
    ][0]
    save_headers = {
        **s.headers,
        "Idempotency-Key": str(uuid.uuid4()),
        "If-Match": make_etag("settings", str(sid), 1),
    }
    body: dict[str, Any] = {"scope": "PROJECT", "values": [], "credentialRefs": []}
    with db_engine.connect() as holder:
        holder.execute(text("SELECT 1 FROM projects WHERE id = :p FOR SHARE"), {"p": s.pid})
        with ThreadPoolExecutor(2) as pool:
            saving = pool.submit(
                client.patch, f"/v2/settings/{sid}", json=body, headers=save_headers
            )
            deadline = time.monotonic() + 15
            while not _blocked(db_engine, 1):
                assert time.monotonic() < deadline, "save never blocked on the project"
            cloning = pool.submit(s.clone, etag, None, copyConfig=True)
            while not (cloning.done() or _blocked(db_engine, 2)):
                assert time.monotonic() < deadline, "clone neither finished nor blocked"
            holder.commit()
            assert cloning.result(timeout=30).status_code == 201
            assert saving.result(timeout=30).status_code == 200


def test_clone_never_carries_model_bindings(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    bound = bind(client, w.sub, w.project, w.body())
    assert bound.status_code == 201, bound.text
    # Point the clone helper at the World's project so the binding sits in the source.
    s = Src(client, db_engine)
    s.tenant, s.uid, s.pid = w.tenant, w.user, w.project
    s.headers = token(w.sub, claims=ADMIN_CLAIMS)
    resp = s.clone(copyConfig=True)
    assert resp.status_code == 201, resp.text
    cid = resp.json()["id"]
    listed = client.get(f"/v2/projects/{cid}/models", headers=s.headers)
    assert listed.status_code == 200
    list_conforms(client, listed)
    assert listed.json() == {"items": [], "nextCursor": None}
    source = client.get(f"/v2/projects/{w.project}/models", headers=s.headers)
    assert [i["id"] for i in source.json()["items"]] == [bound.json()["id"]]
    assert s.q("SELECT count(*) FROM model_bindings WHERE project_id = :p", p=cid)[0][0] == 0

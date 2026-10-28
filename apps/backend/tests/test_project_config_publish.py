"""getConfigVersion and publishProjectConfig through a real PostgreSQL."""

from __future__ import annotations

import logging
import uuid
from typing import Any

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine, text
from sqlalchemy.exc import DBAPIError

from nanobim_backend.api.main import create_app
from nanobim_backend.app.contracts import get_registry
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.domain.project_config import resolve
from nanobim_backend.domain.settings import effective_hash
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_authorization import ADMIN_CLAIMS, ISSUER, NOW, Keys, member, tenant, token, user
from tests.test_projects_read import check, make_project

AREA = "rounding.area.decimals"


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def setup(
    engine: Engine, role: str = "PROJECT_MANAGER", archived: bool = False
) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = make_project(engine, t, "P1", archived=archived)
    member(engine, t, pid, uid, role)
    return t, pid, uid, sub


def get(client: TestClient, sub: str, pid: uuid.UUID) -> Response:
    resp: Response = client.get(f"/v2/projects/{pid}/config-versions/current", headers=token(sub))
    check(client, resp, "getConfigVersion")
    return resp


def publish(
    client: TestClient,
    sub: str,
    pid: uuid.UUID,
    payload: Any,
    if_match: str | None,
    key: uuid.UUID | None = None,
) -> Response:
    headers = {**token(sub), "Idempotency-Key": str(key or uuid.uuid4())}
    if if_match is not None:
        headers["If-Match"] = if_match
    resp: Response = client.post(
        f"/v2/projects/{pid}/config-versions", json=payload, headers=headers
    )
    check(client, resp, "publishProjectConfig")
    return resp


def body(head: Response, values: list[dict[str, Any]], reason: str = "why", **over: Any) -> Any:
    return {"baseVersionId": head.json()["id"], "values": values, "reason": reason, **over}


def rows(engine: Engine, pid: uuid.UUID) -> list[Any]:
    with engine.connect() as conn:
        return list(
            conn.execute(
                text(
                    "SELECT sequence, reason, effective_hash FROM project_config_versions "
                    "WHERE project_id = :p ORDER BY sequence"
                ),
                {"p": pid},
            )
        )


def test_get_returns_sorted_defaults_with_etag(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    resp = get(client, sub, pid)
    assert resp.status_code == 200
    out = resp.json()
    assert out["sequence"] == 1 and out["state"] == "APPROVED" and out["projectId"] == str(pid)
    assert out["values"] == resolve({})
    assert out["effectiveHash"] == effective_hash(resolve({}))
    assert [v["key"] for v in out["values"]] == sorted(v["key"] for v in out["values"])
    assert resp.headers["ETag"] == make_etag("project-config", str(pid), 1)


def test_get_works_on_an_archived_project(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine, "VIEWER", archived=True)
    assert get(client, sub, pid).status_code == 200


def test_get_hides_foreign_and_non_member(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, _ = setup(db_engine)
    _, outsider = user(db_engine, t)
    assert get(client, outsider, pid).status_code == 404
    other = tenant(db_engine)
    _, foreign = user(db_engine, other)
    assert get(client, foreign, pid).status_code == 404


def test_publish_then_read_back(client: TestClient, db_engine: Engine) -> None:
    """TC2-PROJECT-05-P."""
    _, pid, uid, sub = setup(db_engine)
    head = get(client, sub, pid)
    resp = publish(
        client, sub, pid, body(head, [{"key": AREA, "value": 3}], "tighter"), head.headers["ETag"]
    )
    assert resp.status_code == 201, resp.text
    out = resp.json()
    assert out["sequence"] == 2 and out["id"] != head.json()["id"]
    origins = {v["key"]: v["origin"] for v in out["values"]}
    assert origins[AREA] == "PROJECT_OVERRIDE"
    assert {o for k, o in origins.items() if k != AREA} == {"TENANT_DEFAULT"}
    assert {v["key"]: v["value"] for v in out["values"]}[AREA] == 3
    assert resp.headers["ETag"] != head.headers["ETag"]
    again = get(client, sub, pid)
    assert again.json() == out and again.headers["ETag"] == resp.headers["ETag"]
    with db_engine.connect() as conn:
        audit = conn.execute(
            text(
                "SELECT reason, actor_id FROM audit_records "
                "WHERE action = 'project.config.published' AND project_id = :p"
            ),
            {"p": pid},
        ).one()
    assert audit.reason == "tighter" and audit.actor_id == uid
    assert [r.sequence for r in rows(db_engine, pid)] == [1, 2]


def test_null_removes_the_override(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    first = publish(
        client,
        sub,
        pid,
        body(get(client, sub, pid), [{"key": AREA, "value": 3}]),
        get(client, sub, pid).headers["ETag"],
    )
    head = get(client, sub, pid)
    resp = publish(
        client, sub, pid, body(head, [{"key": AREA, "value": None}]), first.headers["ETag"]
    )
    assert resp.status_code == 201, resp.text
    assert resp.json()["values"] == resolve({})
    assert resp.json()["effectiveHash"] == effective_hash(resolve({}))


def test_override_equal_to_default_is_a_change_then_unchanged(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, _, sub = setup(db_engine)
    head = get(client, sub, pid)
    payload = body(head, [{"key": AREA, "value": 2}])
    first = publish(client, sub, pid, payload, head.headers["ETag"])
    assert first.status_code == 201
    assert {v["key"]: v["origin"] for v in first.json()["values"]}[AREA] == "PROJECT_OVERRIDE"
    again = publish(
        client, sub, pid, {**payload, "baseVersionId": first.json()["id"]}, first.headers["ETag"]
    )
    assert again.status_code == 409 and again.json()["code"] == "CONFIG_UNCHANGED"
    assert [r.sequence for r in rows(db_engine, pid)] == [1, 2]


def test_decisions_write_nothing(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    head = get(client, sub, pid)
    etag = head.headers["ETag"]
    ok: list[dict[str, Any]] = [{"key": AREA, "value": 3}]
    cases: list[tuple[Any, str | None, int, str | None]] = [
        (body(head, ok), None, 428, "PRECONDITION_REQUIRED"),
        (body(head, ok), '"project-config:x:9"', 409, "PRECONDITION_FAILED_STALE"),
        (body(head, ok, baseVersionId=str(uuid.uuid4())), etag, 409, "CONFIG_BASE_MISMATCH"),
        (body(head, ok, baseVersionId=None), etag, 409, "CONFIG_BASE_MISMATCH"),
        (body(head, []), etag, 409, "CONFIG_UNCHANGED"),
    ]
    for payload, if_match, status, code in cases:
        resp = publish(client, sub, pid, payload, if_match)
        assert (resp.status_code, resp.json()["code"]) == (status, code), resp.text
    stale = publish(client, sub, pid, body(head, ok), '"project-config:x:9"')
    assert stale.json()["details"] == {"currentSequence": 1}
    assert [r.sequence for r in rows(db_engine, pid)] == [1]
    assert get(client, sub, pid).json() == head.json()


def test_viewer_gets_403_and_it_beats_stale(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine, "VIEWER")
    head = get(client, sub, pid)
    for if_match in (head.headers["ETag"], '"project-config:x:9"'):
        resp = publish(client, sub, pid, body(head, [{"key": AREA, "value": 3}]), if_match)
        assert resp.status_code == 403, resp.text
    assert [r.sequence for r in rows(db_engine, pid)] == [1]


def test_archived_is_409(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine, archived=True)
    head = get(client, sub, pid)
    resp = publish(client, sub, pid, body(head, [{"key": AREA, "value": 3}]), head.headers["ETag"])
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"
    assert [r.sequence for r in rows(db_engine, pid)] == [1]


def test_non_member_publish_is_404(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = setup(db_engine)
    head = get(client, sub, pid)
    _, outsider = user(db_engine, t)
    resp = publish(client, outsider, pid, body(head, []), head.headers["ETag"])
    assert resp.status_code == 404


def test_one_422_lists_every_problem_and_no_value_leaks(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    _, pid, _, sub = setup(db_engine)
    head = get(client, sub, pid)
    secret = "sk-" + "Z" * 24
    values: list[dict[str, Any]] = [
        {"key": "no.such.key", "value": "leak-unknown"},
        {"key": AREA, "value": 1},
        {"key": AREA, "value": 1},
        {"key": "rounding.length.decimals", "value": 7},
        {"key": "rounding.mode", "value": "FLOOR"},
        {"key": "rounding.volume.decimals", "value": 1, "unit": "mm"},
        {"key": "rounding.mode", "value": secret},
    ]
    with caplog.at_level(logging.DEBUG):
        resp = publish(client, sub, pid, body(head, values, "r" * 2001), head.headers["ETag"])
    assert resp.status_code == 422 and resp.json()["code"] == "VALIDATION_FAILED"
    paths = {e["path"] for e in resp.json()["fieldErrors"]}
    assert paths == {
        "/reason",
        "/values/0/key",
        "/values/2/key",
        "/values/3/value",
        "/values/4/value",
        "/values/5/unit",
        "/values/6/key",
        "/values/6/value",
    }
    for leaked in (secret, "FLOOR", "leak-unknown", "r" * 2001):
        assert leaked not in resp.text and leaked not in caplog.text
    assert [r.sequence for r in rows(db_engine, pid)] == [1]


def test_replay_returns_the_stored_201(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    head = get(client, sub, pid)
    payload = body(head, [{"key": AREA, "value": 3}])
    key = uuid.uuid4()
    first = publish(client, sub, pid, payload, head.headers["ETag"], key)
    replay = publish(client, sub, pid, payload, head.headers["ETag"], key)
    assert first.status_code == 201 and replay.status_code == 201
    assert replay.json() == first.json() and replay.headers["ETag"] == first.headers["ETag"]
    assert [r.sequence for r in rows(db_engine, pid)] == [1, 2]
    other = publish(
        client, sub, pid, body(head, [{"key": AREA, "value": 4}]), head.headers["ETag"], key
    )
    assert other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_published_rows_are_append_only(client: TestClient, db_engine: Engine) -> None:
    """TC2-PROJECT-05-N."""
    _, pid, _, sub = setup(db_engine)
    before = rows(db_engine, pid)
    for statement in (
        "UPDATE project_config_versions SET \"values\" = '[]' WHERE project_id = :p",
        "DELETE FROM project_config_versions WHERE project_id = :p",
    ):
        with pytest.raises(DBAPIError, match="append-only"), db_engine.begin() as conn:
            conn.execute(text(statement), {"p": pid})
    assert rows(db_engine, pid) == before
    assert get(client, sub, pid).json()["values"] == resolve({})


def test_missing_head_is_an_invariant_breach(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    with db_engine.begin() as conn:
        conn.execute(text("ALTER TABLE project_config_versions DISABLE TRIGGER USER"))
        conn.execute(text("DELETE FROM project_config_versions WHERE project_id = :p"), {"p": pid})
        conn.execute(text("ALTER TABLE project_config_versions ENABLE TRIGGER USER"))
    resp = client.get(f"/v2/projects/{pid}/config-versions/current", headers=token(sub))
    assert resp.status_code == 500 and resp.json()["code"] == "INTERNAL_ERROR"
    # Deliberate database corruption produces an internal failure outside the route's catalog.
    assert get_registry().validate("error", resp.json()) == []


def test_create_project_inserts_sequence_one(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    resp = client.post(
        "/v2/projects",
        json={
            "code": "NEW-1",
            "name": "New",
            "ownerId": str(uid),
            "mode": "DESIGN",
            "timezone": "UTC",
        },
        headers={
            **token(sub, claims=ADMIN_CLAIMS),
            "Idempotency-Key": str(uuid.uuid4()),
        },
    )
    check(client, resp, "createProject")
    assert resp.status_code == 201, resp.text
    pid = uuid.UUID(resp.json()["id"])
    (row,) = rows(db_engine, pid)
    assert (row.sequence, row.reason) == (1, "initial")
    assert get(client, sub, pid).json()["values"] == resolve({})


def clone(client: TestClient, sub: str, pid: uuid.UUID, code: str, copy_config: bool) -> Response:
    admin = token(sub, claims=ADMIN_CLAIMS)
    source = client.get(f"/v2/projects/{pid}", headers=admin)
    check(client, source, "getProject")
    etag = source.headers["ETag"]
    resp: Response = client.post(
        f"/v2/projects/{pid}/clone",
        json={"newCode": code, "newName": code, "copyConfig": copy_config, "copyTemplates": False},
        headers={**admin, "Idempotency-Key": str(uuid.uuid4()), "If-Match": etag},
    )
    check(client, resp, "cloneProject")
    return resp


def test_clone_copies_only_overrides_when_asked(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub = setup(db_engine)
    head = get(client, sub, pid)
    publish(client, sub, pid, body(head, [{"key": AREA, "value": 4}]), head.headers["ETag"])
    copied = clone(client, sub, pid, "C-1", True)
    plain = clone(client, sub, pid, "C-2", False)
    assert copied.status_code == 201 and plain.status_code == 201, copied.text + plain.text
    with db_engine.connect() as conn:
        found = {
            r.project_id: r
            for r in conn.execute(
                text(
                    'SELECT project_id, sequence, reason, "values" '
                    "FROM project_config_versions WHERE project_id = ANY(:ids)"
                ),
                {"ids": [uuid.UUID(copied.json()["id"]), uuid.UUID(plain.json()["id"])]},
            )
        }
    cloned = found[uuid.UUID(copied.json()["id"])]
    assert cloned.sequence == 1 and cloned.reason == "initial"
    assert cloned.values == resolve({AREA: 4})
    assert found[uuid.UUID(plain.json()["id"])].values == resolve({})


def test_migration_backfills_every_existing_project(pg_server: str) -> None:
    name = f"config_backfill_{uuid.uuid4().hex[:8]}"
    _execute_autocommit(pg_server, f'CREATE DATABASE "{name}"')
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/{name}")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0023")
            conn.commit()
            t, owner, pid = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
            conn.execute(
                text("INSERT INTO tenants (id, oidc_issuer) VALUES (:t, 'https://i.example')"),
                {"t": t},
            )
            conn.execute(
                text(
                    "INSERT INTO users (id, tenant_id, oidc_issuer, oidc_subject, active) "
                    "VALUES (:u, :t, 'https://i.example', 's', true)"
                ),
                {"u": owner, "t": t},
            )
            conn.execute(
                text(
                    "INSERT INTO projects (id, tenant_id, code, code_normalized, name, owner_id, "
                    "mode, timezone) VALUES (:p, :t, 'A', 'a', 'n', :u, 'DESIGN', 'UTC')"
                ),
                {"p": pid, "t": t, "u": owner},
            )
            conn.commit()
            command.upgrade(config, "head")
            conn.commit()
            (row,) = conn.execute(
                text(
                    'SELECT sequence, reason, created_by, "values", effective_hash '
                    "FROM project_config_versions WHERE project_id = :p"
                ),
                {"p": pid},
            )
            assert (row.sequence, row.reason, row.created_by) == (1, "initial", owner)
            assert row.values == resolve({})
            assert row.effective_hash == effective_hash(resolve({}))
    finally:
        engine.dispose()

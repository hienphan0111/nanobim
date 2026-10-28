"""authorize_project through a real PostgreSQL and a test route."""

from __future__ import annotations

import threading
import uuid
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from typing import Annotated, Any

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import Depends
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine, Row, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.api.authorization import (
    OrgScope,
    require_org_capability,
    require_project_capability,
)
from nanobim_backend.api.main import create_app
from nanobim_backend.app.auth import Principal, verify_access_token
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.identity import org_capabilities, resolve_caller
from nanobim_backend.app.messages import message_for
from nanobim_backend.app.ports import UserRecord
from nanobim_backend.domain.capabilities import MEMBER_WRITE, ORG_ADMIN, PROJECT_READ
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.config_seed import seed_config_head

ISSUER = "https://idp.example"
AUDIENCE = "nanobim-api"
NOW = datetime(2026, 10, 21, 12, 0, 0, tzinfo=UTC)
PRIVATE = rsa.generate_private_key(public_exponent=65537, key_size=2048)

ARCHIVED_WRITE = require_project_capability(MEMBER_WRITE, allow_archived=True)


class Keys:
    def get_key(self, kid: str) -> rsa.RSAPublicKey:
        return PRIVATE.public_key()


def token(
    subject: str, issuer: str = ISSUER, claims: Mapping[str, object] | None = None
) -> dict[str, str]:
    payload = {
        **(claims or {}),
        "iss": issuer,
        "aud": AUDIENCE,
        "sub": subject,
        "exp": int(NOW.timestamp()) + 300,
    }
    encoded = jwt.encode(payload, PRIVATE, algorithm="RS256", headers={"kid": "k1"})
    return {"Authorization": f"Bearer {encoded}"}


def tenant(engine: Engine, issuer: str | None = None) -> uuid.UUID:
    """The first tenant of a test owns ISSUER; later ones get their own issuer."""
    tid = uuid.uuid4()
    with engine.begin() as conn:
        if issuer is None:
            taken = conn.execute(
                text("SELECT 1 FROM tenants WHERE oidc_issuer = :i"), {"i": ISSUER}
            ).first()
            issuer = f"https://other.example/{tid}" if taken else ISSUER
        conn.execute(
            text("INSERT INTO tenants (id, oidc_issuer) VALUES (:i, :iss)"),
            {"i": tid, "iss": issuer},
        )
    return tid


def user(engine: Engine, tid: uuid.UUID, active: bool = True) -> tuple[uuid.UUID, str]:
    uid, sub = uuid.uuid4(), f"sub-{uuid.uuid4()}"
    with engine.begin() as conn:
        issuer: str = conn.execute(
            text("SELECT oidc_issuer FROM tenants WHERE id = :t"), {"t": tid}
        ).scalar_one()
        conn.execute(
            text(
                "INSERT INTO users (id, tenant_id, oidc_issuer, oidc_subject, active) "
                "VALUES (:i, :t, :iss, :s, :a)"
            ),
            {"i": uid, "t": tid, "iss": issuer, "s": sub, "a": active},
        )
    return uid, sub


def project(engine: Engine, tid: uuid.UUID, archived: bool = False) -> uuid.UUID:
    pid = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO projects (id, tenant_id, code, code_normalized, name, owner_id, "
                "mode, timezone, archived_at) VALUES (:i, :t, :c, :c, 'n', :o, 'DESIGN', "
                "'UTC', CASE WHEN :a THEN now() END)"
            ),
            {"i": pid, "t": tid, "c": str(pid)[:8], "o": uuid.uuid4(), "a": archived},
        )
        conn.execute(
            text(
                "INSERT INTO settings_scopes (id, tenant_id, kind, owner_id) "
                "VALUES (gen_random_uuid(), :t, 'PROJECT', :i)"
            ),
            {"t": tid, "i": pid},
        )
        seed_config_head(conn, tid, pid)
    return pid


def member(
    engine: Engine, tid: uuid.UUID, pid: uuid.UUID, uid: uuid.UUID, role: str, active: bool = True
) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO project_memberships (tenant_id, project_id, user_id, roles, active) "
                "VALUES (:t, :p, :u, ARRAY[CAST(:r AS text)], :a)"
            ),
            {"t": tid, "p": pid, "u": uid, "r": role, "a": active},
        )


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW

    @app.get("/_p/{projectId}/read")
    def read(
        scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_READ))],
    ) -> dict[str, object]:
        return {"tenant": str(scope.tenant_id), "caps": sorted(scope.capabilities)}

    @app.post("/_p/{projectId}/write")
    def write(
        scope: Annotated[ProjectScope, Depends(require_project_capability(MEMBER_WRITE))],
    ) -> dict[str, str]:
        return {"ok": "1"}

    @app.post("/_p/{projectId}/write-archived")
    def write_archived(
        scope: Annotated[ProjectScope, Depends(ARCHIVED_WRITE)],
    ) -> dict[str, str]:
        return {"ok": "1"}

    return TestClient(app)


def stripped(resp: Response) -> dict[str, object]:
    body: dict[str, object] = resp.json()
    body.pop("correlationId")
    return body


def test_hidden_404s_are_identical(client: TestClient, db_engine: Engine) -> None:
    a, b = tenant(db_engine), tenant(db_engine)
    uid, sub = user(db_engine, a)
    other_uid, _ = user(db_engine, a)
    foreign = project(db_engine, b)
    unjoined = project(db_engine, a)
    inactive = project(db_engine, a)
    member(db_engine, a, unjoined, other_uid, "VIEWER")
    member(db_engine, a, inactive, uid, "PROJECT_MANAGER", active=False)
    ghost = client.get(f"/_p/{uuid.uuid4()}/read", headers=token(sub))
    assert ghost.status_code == 404
    assert stripped(ghost)["code"] == "NOT_FOUND"
    for pid in (foreign, unjoined, inactive):
        resp = client.get(f"/_p/{pid}/read", headers=token(sub))
        assert resp.status_code == 404
        assert stripped(resp) == stripped(ghost)


def test_viewer_write_is_403_without_details(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = project(db_engine, t)
    member(db_engine, t, pid, uid, "VIEWER")
    assert client.get(f"/_p/{pid}/read", headers=token(sub)).status_code == 200
    resp = client.post(f"/_p/{pid}/write", headers=token(sub))
    assert resp.status_code == 403
    body = resp.json()
    assert body["code"] == "FORBIDDEN"
    assert body["message"] == message_for("FORBIDDEN")
    assert "details" not in body


def user_rows(engine: Engine, sub: str | None = None) -> list[Row[Any]]:
    query = "SELECT * FROM users" + (" WHERE oidc_subject = :s" if sub else "")
    with engine.begin() as conn:
        return list(conn.execute(text(query), {"s": sub}))


def test_inactive_user_is_401_and_not_reactivated(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t, active=False)
    pid = project(db_engine, t)
    member(db_engine, t, pid, uid, "PROJECT_MANAGER")
    resp = client.get(f"/_p/{pid}/read", headers=token(sub, claims={"name": "New Name"}))
    assert resp.status_code == 401
    assert resp.json()["code"] == "UNAUTHENTICATED"
    assert resp.headers["WWW-Authenticate"] == "Bearer"
    (row,) = user_rows(db_engine, sub)
    assert row.active is False
    assert row.display_name == ""


def test_unknown_issuer_is_401_and_creates_no_user(client: TestClient, db_engine: Engine) -> None:
    tenant(db_engine)
    resp = client.get(f"/_p/{uuid.uuid4()}/read", headers=token("s", issuer="https://rogue"))
    assert resp.status_code == 401
    assert user_rows(db_engine) == []


def test_unknown_issuer_with_trusted_config_still_401(
    client: TestClient, db_engine: Engine
) -> None:
    # The configured issuer has no tenant row.
    resp = client.get(f"/_p/{uuid.uuid4()}/read", headers=token("someone"))
    assert resp.status_code == 401
    assert resp.headers["WWW-Authenticate"] == "Bearer"
    assert resp.json()["code"] == "UNAUTHENTICATED"
    assert user_rows(db_engine) == []


def test_first_request_provisions_user_without_membership(
    client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    pid = project(db_engine, t)
    claims = {"name": "  Ada Lovelace ", "email": "ada@example.com"}
    resp = client.get(f"/_p/{pid}/read", headers=token("new-sub", claims=claims))
    assert resp.status_code == 404  # provisioned, but no membership is created
    (row,) = user_rows(db_engine, "new-sub")
    assert row.tenant_id == t
    assert row.oidc_issuer == ISSUER
    assert (row.display_name, row.email, row.active) == ("Ada Lovelace", "ada@example.com", True)
    with db_engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM project_memberships")).scalar_one() == 0
    client.get(f"/_p/{pid}/read", headers=token("new-sub", claims=claims))
    assert len(user_rows(db_engine, "new-sub")) == 1


@pytest.mark.parametrize("existing_user", [False, True])
@pytest.mark.parametrize(
    ("claims", "name", "email"),
    [
        ({}, "sub-x", None),
        ({"preferred_username": "ada"}, "ada", None),
        ({"name": "  ", "preferred_username": "ada"}, "ada", None),
        ({"name": 42, "email": 7}, "sub-x", None),
        ({"name": "n" * 500, "email": "a@" + "b" * 400}, "n" * 200, None),
        ({"email": "a@b@c"}, "sub-x", None),
        ({"email": "nobody"}, "sub-x", None),
        ({"name": ["x"], "preferred_username": {"a": 1}}, "sub-x", None),
        ({"name": "Ada\u0000", "preferred_username": "ada"}, "ada", None),
        ({"name": "\ud800", "preferred_username": "ada"}, "ada", None),
        ({"preferred_username": "ada\u0000"}, "sub-x", None),
        ({"email": "ada\u0000@example.com"}, "sub-x", None),
        ({"email": "\udfff@example.com"}, "sub-x", None),
    ],
)
def test_odd_profile_claims_never_fail_the_request(
    client: TestClient,
    db_engine: Engine,
    claims: dict[str, object],
    name: str,
    email: str | None,
    existing_user: bool,
) -> None:
    t = tenant(db_engine)
    pid = project(db_engine, t)
    if existing_user:
        resp = client.get(
            f"/_p/{pid}/read",
            headers=token("sub-x", claims={"name": "Old", "email": "old@example.com"}),
        )
        assert resp.status_code == 404
    resp = client.get(f"/_p/{pid}/read", headers=token("sub-x", claims=claims))
    assert resp.status_code == 404
    (row,) = user_rows(db_engine, "sub-x")
    assert (row.display_name, row.email) == (name, email)


def test_profile_refreshed_when_token_values_change(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    pid = project(db_engine, t)
    client.get(f"/_p/{pid}/read", headers=token("s1", claims={"name": "Old", "email": "o@x.io"}))
    client.get(f"/_p/{pid}/read", headers=token("s1", claims={"name": "New"}))
    (row,) = user_rows(db_engine, "s1")
    assert (row.display_name, row.email, row.active) == ("New", None, True)


def test_concurrent_first_requests_leave_one_row(db_engine: Engine) -> None:
    t = tenant(db_engine)
    principal = Principal(ISSUER, "racer", None, NOW, name="Racer")
    barrier = threading.Barrier(8)

    def call() -> UserRecord:
        uow = SqlUnitOfWork(db_engine)
        barrier.wait()
        with uow:
            return resolve_caller(uow, principal)

    with ThreadPoolExecutor(8) as pool:
        users = [f.result() for f in [pool.submit(call) for _ in range(8)]]
    assert {u.user_id for u in users} == {users[0].user_id}
    assert users[0].tenant_id == t
    assert len(user_rows(db_engine, "racer")) == 1


def test_second_tenant_with_same_issuer_fails(db_engine: Engine) -> None:
    tenant(db_engine, "https://dup.example")
    with pytest.raises(IntegrityError, match="uq_tenants_oidc_issuer"):
        tenant(db_engine, "https://dup.example")


def test_membership_revocation_applies_immediately(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = project(db_engine, t)
    member(db_engine, t, pid, uid, "VIEWER")
    assert client.get(f"/_p/{pid}/read", headers=token(sub)).status_code == 200
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET active = false WHERE user_id = :u"), {"u": uid}
        )
    assert client.get(f"/_p/{pid}/read", headers=token(sub)).status_code == 404


def test_archived_project(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = project(db_engine, t, archived=True)
    member(db_engine, t, pid, uid, "PROJECT_MANAGER")
    assert client.get(f"/_p/{pid}/read", headers=token(sub)).status_code == 200
    resp = client.post(f"/_p/{pid}/write", headers=token(sub))
    assert resp.status_code == 409
    assert resp.json()["code"] == "PROJECT_ARCHIVED"
    assert client.post(f"/_p/{pid}/write-archived", headers=token(sub)).status_code == 200


def test_allow_archived_still_requires_capability(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = project(db_engine, t, archived=True)
    member(db_engine, t, pid, uid, "VIEWER")
    resp = client.post(f"/_p/{pid}/write-archived", headers=token(sub))
    assert resp.status_code == 403
    assert resp.json()["code"] == "FORBIDDEN"
    assert "details" not in resp.json()


def test_malformed_project_id_is_400(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    resp = client.get("/_p/not-a-uuid/read", headers=token(sub))
    assert resp.status_code == 400
    assert resp.json()["code"] == "VALIDATION_FAILED"


def test_missing_token_is_401(client: TestClient) -> None:
    assert client.get(f"/_p/{uuid.uuid4()}/read").status_code == 401


def test_user_of_another_tenant_never_reads_its_projects(
    client: TestClient, db_engine: Engine
) -> None:
    a, b = tenant(db_engine), tenant(db_engine)  # a owns ISSUER
    uid, sub = user(db_engine, b)  # mapped to b under b's issuer
    pid = project(db_engine, b)
    member(db_engine, b, pid, uid, "ENGINEER")
    # A token for tenant a's issuer with b's subject is a different identity: provisioned in a.
    resp = client.get(f"/_p/{pid}/read", headers=token(sub))
    assert resp.status_code == 404
    (row,) = [r for r in user_rows(db_engine, sub) if r.oidc_issuer == ISSUER]
    assert row.tenant_id == a
    assert row.id != uid


def test_backfill_sets_single_issuer_and_refuses_ambiguity(pg_server: str) -> None:
    from alembic import command
    from alembic.config import Config

    from nanobim_backend.infra.db import make_engine
    from nanobim_backend.infra.migrate import MIGRATIONS_DIR

    admin = make_engine(f"{pg_server}/postgres")
    with admin.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.execute(text("CREATE DATABASE backfill_ok"))
        conn.execute(text("CREATE DATABASE backfill_bad"))
        conn.execute(text("CREATE DATABASE backfill_shared"))
    admin.dispose()

    def seed(url: str, issuers: list[str]) -> tuple[Engine, uuid.UUID, uuid.UUID]:
        config = Config()
        config.set_main_option("script_location", str(MIGRATIONS_DIR))
        engine = make_engine(url)
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0007")
            conn.commit()
            tid, empty = uuid.uuid4(), uuid.uuid4()
            conn.execute(text("INSERT INTO tenants (id) VALUES (:a), (:b)"), {"a": tid, "b": empty})
            for i, iss in enumerate(issuers):
                conn.execute(
                    text(
                        "INSERT INTO users (id, tenant_id, oidc_issuer, oidc_subject) "
                        "VALUES (:i, :t, :iss, :s)"
                    ),
                    {"i": uuid.uuid4(), "t": tid, "iss": iss, "s": f"s{i}"},
                )
            conn.commit()
            return engine, tid, empty

    def run_upgrade(engine: Engine) -> None:
        config = Config()
        config.set_main_option("script_location", str(MIGRATIONS_DIR))
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0008")
            conn.commit()

    ok, tid, empty = seed(
        f"{pg_server}/backfill_ok", ["https://one.example", "https://one.example"]
    )
    run_upgrade(ok)
    with ok.connect() as conn:
        rows: dict[uuid.UUID, str | None] = dict(
            conn.execute(text("SELECT id, oidc_issuer FROM tenants")).all()
        )
    assert rows == {tid: "https://one.example", empty: None}
    ok.dispose()

    bad, _, _ = seed(f"{pg_server}/backfill_bad", ["https://one.example", "https://two.example"])
    with pytest.raises(RuntimeError, match="more than one issuer"):
        run_upgrade(bad)
    bad.dispose()

    shared, _, other_tenant = seed(f"{pg_server}/backfill_shared", ["https://one.example"])
    with shared.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id, tenant_id, oidc_issuer, oidc_subject) "
                "VALUES (:i, :t, 'https://one.example', 'other-subject')"
            ),
            {"i": uuid.uuid4(), "t": other_tenant},
        )
    with pytest.raises(RuntimeError, match="used by users of more than one tenant"):
        run_upgrade(shared)
    shared.dispose()


ORG_ADMIN_ROUTE = require_org_capability(ORG_ADMIN)
ADMIN_CLAIMS = {"realm_access": {"roles": ["nanobim-org-admin"]}}


@pytest.fixture
def org_client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW

    @app.get("/_o/admin")
    def admin(scope: Annotated[OrgScope, Depends(ORG_ADMIN_ROUTE)]) -> dict[str, object]:
        return {"caps": sorted(scope.capabilities)}

    @app.get("/_p/{projectId}/read")
    def read(
        scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_READ))],
    ) -> dict[str, str]:
        return {"ok": "1"}

    return TestClient(app)


@pytest.mark.parametrize(
    ("claims", "expected"),
    [
        ({"realm_access": {"roles": ["nanobim-org-admin"]}}, {ORG_ADMIN}),
        ({"realm_access": {"roles": ["x", 1, None, "nanobim-org-admin"]}}, {ORG_ADMIN}),
        ({}, set()),
        ({"realm_access": {"roles": "nanobim-org-admin"}}, set()),
        ({"realm_access": {"roles": [1, None]}}, set()),
        ({"realm_access": ["nanobim-org-admin"]}, set()),
        ({"realm_access": {}}, set()),
    ],
)
def test_org_capabilities_from_token(claims: dict[str, object], expected: set[str]) -> None:
    principal = verify_access_token(
        token("s", claims=claims)["Authorization"].removeprefix("Bearer "),
        Keys(),
        ISSUER,
        AUDIENCE,
        NOW,
    )
    assert org_capabilities(principal) == expected


def test_org_dependency_403_without_role_and_follows_token(
    org_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    plain = org_client.get("/_o/admin", headers=token(sub))
    assert plain.status_code == 403
    assert plain.json()["code"] == "FORBIDDEN"
    granted = org_client.get("/_o/admin", headers=token(sub, claims=ADMIN_CLAIMS))
    assert granted.status_code == 200
    assert granted.json() == {"caps": [ORG_ADMIN]}
    assert org_client.get("/_o/admin", headers=token(sub)).status_code == 403


def test_org_dependency_401_for_unknown_issuer_and_inactive_user(
    org_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    _, inactive = user(db_engine, t, active=False)
    resp = org_client.get("/_o/admin", headers=token(inactive, claims=ADMIN_CLAIMS))
    assert resp.status_code == 401
    assert resp.json()["code"] == "UNAUTHENTICATED"
    other = org_client.get(
        "/_o/admin", headers=token("x", issuer="https://nope.example", claims=ADMIN_CLAIMS)
    )
    assert other.status_code == 401


def test_org_dependency_401_for_trusted_issuer_without_tenant(
    org_client: TestClient, db_engine: Engine
) -> None:
    # The token passes verification, but its configured issuer has no tenant row.
    resp = org_client.get("/_o/admin", headers=token("new-admin", claims=ADMIN_CLAIMS))
    assert resp.status_code == 401
    assert resp.json()["code"] == "UNAUTHENTICATED"
    assert resp.headers["WWW-Authenticate"] == "Bearer"
    assert user_rows(db_engine) == []


def test_org_admin_without_membership_still_404_on_project(
    org_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    pid = project(db_engine, t)
    resp = org_client.get(f"/_p/{pid}/read", headers=token(sub, claims=ADMIN_CLAIMS))
    assert resp.status_code == 404

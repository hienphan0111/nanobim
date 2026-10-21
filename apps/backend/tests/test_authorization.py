"""authorize_project through a real PostgreSQL and a test route."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import Depends
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine, text

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.main import create_app
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.messages import message_for
from nanobim_backend.domain.capabilities import MEMBER_WRITE, PROJECT_READ
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork

ISSUER = "https://idp.example"
AUDIENCE = "nanobim-api"
NOW = datetime(2026, 10, 21, 12, 0, 0, tzinfo=UTC)
PRIVATE = rsa.generate_private_key(public_exponent=65537, key_size=2048)

ARCHIVED_WRITE = require_project_capability(MEMBER_WRITE, allow_archived=True)


class Keys:
    def get_key(self, kid: str) -> rsa.RSAPublicKey:
        return PRIVATE.public_key()


def token(subject: str) -> dict[str, str]:
    payload = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": subject,
        "exp": int(NOW.timestamp()) + 300,
    }
    encoded = jwt.encode(payload, PRIVATE, algorithm="RS256", headers={"kid": "k1"})
    return {"Authorization": f"Bearer {encoded}"}


def tenant(engine: Engine) -> uuid.UUID:
    tid = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(text("INSERT INTO tenants (id) VALUES (:i)"), {"i": tid})
    return tid


def user(engine: Engine, tid: uuid.UUID, active: bool = True) -> tuple[uuid.UUID, str]:
    uid, sub = uuid.uuid4(), f"sub-{uuid.uuid4()}"
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id, tenant_id, oidc_issuer, oidc_subject, active) "
                "VALUES (:i, :t, :iss, :s, :a)"
            ),
            {"i": uid, "t": tid, "iss": ISSUER, "s": sub, "a": active},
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


def test_unknown_and_inactive_user_are_401(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t, active=False)
    pid = project(db_engine, t)
    member(db_engine, t, pid, uid, "PROJECT_MANAGER")
    assert client.get(f"/_p/{pid}/read", headers=token(sub)).status_code == 401
    resp = client.get(f"/_p/{pid}/read", headers=token("no-such-subject"))
    assert resp.status_code == 401
    assert resp.json()["code"] == "UNAUTHENTICATED"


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

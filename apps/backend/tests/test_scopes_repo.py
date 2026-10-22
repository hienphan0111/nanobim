import uuid

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.ports import MembershipRecord, UserRecord
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork

ISSUER = "https://idp.example"


def _tenant(engine: Engine, issuer: str | None = None) -> uuid.UUID:
    tid = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(
            text("INSERT INTO tenants (id, oidc_issuer) VALUES (:i, :iss)"),
            {"i": tid, "iss": issuer or f"https://idp.example/{tid}"},
        )
    return tid


def _user(
    engine: Engine,
    tenant: uuid.UUID,
    issuer: str | None = None,
    subject: str | None = None,
    active: bool = True,
) -> uuid.UUID:
    uid = uuid.uuid4()
    with engine.begin() as conn:
        if issuer is None:
            issuer = conn.execute(
                text("SELECT oidc_issuer FROM tenants WHERE id = :t"), {"t": tenant}
            ).scalar_one()
        conn.execute(
            text(
                "INSERT INTO users (id, tenant_id, oidc_issuer, oidc_subject, active) "
                "VALUES (:i, :t, :iss, :sub, :a)"
            ),
            {"i": uid, "t": tenant, "iss": issuer, "sub": subject or str(uid), "a": active},
        )
    return uid


def _project(
    engine: Engine,
    tenant: uuid.UUID,
    code: str = "P-1",
    archived: bool = False,
    normalized: str | None = None,
    with_scope: bool = True,
) -> uuid.UUID:
    pid = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO projects (id, tenant_id, code, code_normalized, name, owner_id, "
                "mode, timezone, archived_at) VALUES (:i, :t, :c, :n, 'n', :o, 'DESIGN', "
                "'UTC', CASE WHEN :arch THEN now() END)"
            ),
            {
                "i": pid,
                "t": tenant,
                "c": code,
                "n": normalized or code.upper(),
                "o": uuid.uuid4(),
                "arch": archived,
            },
        )
        if with_scope:
            conn.execute(
                text(
                    "INSERT INTO settings_scopes (id, tenant_id, kind, owner_id) "
                    "VALUES (gen_random_uuid(), :t, 'PROJECT', :i)"
                ),
                {"t": tenant, "i": pid},
            )
    return pid


def _member(
    engine: Engine,
    tenant: uuid.UUID,
    project: uuid.UUID,
    user: uuid.UUID,
    roles: str = "ARRAY['VIEWER']",
    active: bool = True,
) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                f"INSERT INTO project_memberships (tenant_id, project_id, user_id, roles, active)"
                f" VALUES (:t, :p, :u, {roles}, :a)"
            ),
            {"t": tenant, "p": project, "u": user, "a": active},
        )


def test_cross_tenant_membership_rejected_by_fk(db_engine: Engine) -> None:
    a, b = _tenant(db_engine), _tenant(db_engine)
    project, user = _project(db_engine, a), _user(db_engine, b)
    with pytest.raises(IntegrityError, match="foreign key"):
        _member(db_engine, a, project, user)
    with pytest.raises(IntegrityError, match="foreign key"):
        _member(db_engine, b, project, user)


def test_normalized_code_unique_per_tenant_only(db_engine: Engine) -> None:
    a, b = _tenant(db_engine), _tenant(db_engine)
    _project(db_engine, a, "ab-1", normalized="AB-1")
    with pytest.raises(IntegrityError, match="uq_projects_tenant_code"):
        _project(db_engine, a, "AB-1", normalized="AB-1")
    _project(db_engine, b, "ab-1", normalized="AB-1")


@pytest.mark.parametrize(
    "roles",
    [
        "ARRAY['ADMIN']",
        "ARRAY['VIEWER','ADMIN']",
        "ARRAY[]::text[]",
        "ARRAY[['VIEWER','ENGINEER']]",
    ],
)
def test_invalid_roles_rejected(db_engine: Engine, roles: str) -> None:
    t = _tenant(db_engine)
    project, user = _project(db_engine, t), _user(db_engine, t)
    with pytest.raises(IntegrityError, match="ck_memberships_roles"):
        _member(db_engine, t, project, user, roles)


def test_project_membership_lookup(db_engine: Engine) -> None:
    a, b = _tenant(db_engine), _tenant(db_engine)
    project, user = _project(db_engine, a), _user(db_engine, a)
    archived = _project(db_engine, a, "OLD", archived=True)
    _member(db_engine, a, project, user, "ARRAY['VIEWER','ENGINEER']")
    _member(db_engine, a, archived, user, active=False)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.scopes.project_membership(b, project, user) is None
        assert uow.scopes.project_membership(a, project, user) == MembershipRecord(
            False, frozenset({"VIEWER", "ENGINEER"}), True
        )
        assert uow.scopes.project_membership(a, archived, user) == MembershipRecord(
            True, frozenset({"VIEWER"}), False
        )
        assert uow.scopes.project_membership(a, project, uuid.uuid4()) == MembershipRecord(
            False, frozenset(), False
        )
        assert uow.scopes.project_membership(a, uuid.uuid4(), user) is None


def test_resolve_user(db_engine: Engine) -> None:
    t, t2 = _tenant(db_engine, ISSUER), _tenant(db_engine, "https://other")
    user = _user(db_engine, t, subject="sub-1", active=False)
    other = _user(db_engine, t2, subject="sub-1")
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.scopes.resolve_user(ISSUER, "sub-1") == UserRecord(user, t, False, "", None)
        assert uow.scopes.resolve_user("https://other", "sub-1") == UserRecord(
            other, t2, True, "", None
        )
        assert uow.scopes.resolve_user(ISSUER, "unknown") is None


def test_user_issuer_must_match_tenant_issuer(db_engine: Engine) -> None:
    a, b = _tenant(db_engine, "https://a.example"), _tenant(db_engine, "https://b.example")
    with pytest.raises(IntegrityError, match="fk_users_tenant_issuer"):
        _user(db_engine, b, issuer="https://a.example")
    assert a != b


def test_migration_downgrade_and_upgrade_roundtrip(pg_server: str) -> None:
    from alembic import command
    from alembic.config import Config

    from nanobim_backend.infra.db import make_engine
    from nanobim_backend.infra.migrate import MIGRATIONS_DIR, upgrade

    name = f"nanobim_{uuid.uuid4().hex}"
    admin = make_engine(f"{pg_server}/postgres")
    with admin.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    admin.dispose()
    url = f"{pg_server}/{name}"
    upgrade(url)
    engine = make_engine(url)
    try:
        config = Config()
        config.set_main_option("script_location", str(MIGRATIONS_DIR))
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.downgrade(config, "0007")
            conn.commit()
            assert not conn.execute(
                text(
                    "SELECT 1 FROM information_schema.columns WHERE column_name = 'oidc_issuer' "
                    "AND table_name = 'tenants'"
                )
            ).first()
            command.upgrade(config, "head")
            conn.commit()
            command.downgrade(config, "0004")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('tenants')")).scalar_one() is None
        upgrade(url)
        with engine.connect() as conn:
            assert conn.execute(text("SELECT to_regclass('project_memberships')")).scalar_one()
    finally:
        engine.dispose()

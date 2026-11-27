"""Viewpoints table and repository on real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import replace
from datetime import UTC, datetime

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Engine, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from nanobim_backend.app.ports import ViewpointRow
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.infra.viewpoints_repo import SqlViewpointRepository
from tests.conftest import _execute_autocommit
from tests.test_model_bindings_repo import Ctx as BindingCtx
from tests.test_scopes_repo import _project
from tests.test_sources_repo import T0, _asset, _intent, _revision

SHA = "b" * 64


class Ctx(BindingCtx):
    def __init__(self, engine: Engine) -> None:
        super().__init__(engine)
        self.binding_row = self.row("K1")
        self.store(self.binding_row)
        intent = _intent(self.tenant, self.project, self.user)
        asset = _asset(intent, intent.id)
        self.revision = _revision(intent, asset.id)
        with SqlUnitOfWork(engine) as uow:
            uow.sources.insert_intent(intent)
            uow.sources.insert_asset_with_revision(asset, self.revision)

    def viewpoint(self, **overrides: object) -> ViewpointRow:
        vid = uuid.uuid4()
        row = ViewpointRow(
            id=vid,
            tenant_id=self.tenant,
            project_id=self.project,
            image_revision_id=self.revision.id,
            image_sha256=SHA,
            captured_at=T0,
            source_kind="REVIT_CAPTURE",
            target={
                "z": 1,
                "context": {"bindingId": str(self.binding_row.id)},
                "camera": {"eye": [1.5, -2.25, 3e-3], "fov": 45.0},
                "elementUniqueIds": [],
            },
            binding_id=self.binding_row.id,
            created_by=self.user,
            created_at=datetime(2026, 11, 7, tzinfo=UTC),
        )
        # Tests override heterogeneous dataclass fields, which cannot share one value type.
        return replace(row, **overrides)  # type: ignore[arg-type]

    def put(self, row: ViewpointRow) -> None:
        with SqlUnitOfWork(self.engine) as uow:
            uow.viewpoints.insert(row)


def test_migration_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE viewpoints_0027_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/viewpoints_0027_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('viewpoints')")).scalar()
            command.downgrade(config, "0026")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('viewpoints')")).scalar() is None
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('viewpoints')")).scalar()
    finally:
        engine.dispose()
    assert ScriptDirectory.from_config(config).get_heads() == ["0029"]


def test_insert_get_roundtrip(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    row = w.viewpoint()
    w.put(row)
    with SqlUnitOfWork(db_engine) as uow:
        got = uow.viewpoints.get(w.tenant, w.project, row.id)
    assert got == row
    assert got is not None
    assert got.target == row.target
    assert got.target["elementUniqueIds"] == []
    assert got.target["camera"] == {"eye": [1.5, -2.25, 3e-3], "fov": 45.0}


def test_get_is_scoped_by_tenant_and_project(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    row = w.viewpoint()
    w.put(row)
    other_project = _project(db_engine, w.tenant, code="P-2")
    other = Ctx(db_engine)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.viewpoints.get(w.tenant, other_project, row.id) is None
        assert uow.viewpoints.get(other.tenant, w.project, row.id) is None
        assert uow.viewpoints.get(w.tenant, w.project, uuid.uuid4()) is None


def test_duplicate_id_rejected(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    row = w.viewpoint()
    w.put(row)
    with pytest.raises(IntegrityError):
        w.put(row)


@pytest.mark.parametrize("sha", ["B" * 64, "b" * 63, "g" * 64, "b" * 65])
def test_bad_sha256_rejected(db_engine: Engine, sha: str) -> None:
    w = Ctx(db_engine)
    with pytest.raises(IntegrityError, match="ck_viewpoints_image_sha256"):
        w.put(w.viewpoint(image_sha256=sha))


def test_unknown_source_kind_rejected(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    with pytest.raises(IntegrityError, match="ck_viewpoints_source_kind"):
        w.put(w.viewpoint(source_kind="OTHER"))


def test_unknown_binding_or_revision_rejected(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    with pytest.raises(IntegrityError, match="fk_viewpoints_binding"):
        w.put(w.viewpoint(binding_id=uuid.uuid4()))
    with pytest.raises(IntegrityError, match="fk_viewpoints_image_revision"):
        w.put(w.viewpoint(image_revision_id=uuid.uuid4()))


def test_foreign_binding_or_revision_rejected(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    other_project = _project(db_engine, w.tenant, code="P-2")
    other = Ctx(db_engine)
    project_binding = w.row("K2", project_id=other_project)
    w.store(project_binding)
    intent = _intent(w.tenant, other_project, w.user)
    asset = _asset(intent, intent.id)
    project_revision = _revision(intent, asset.id)
    with SqlUnitOfWork(db_engine) as uow:
        uow.sources.insert_intent(intent)
        uow.sources.insert_asset_with_revision(asset, project_revision)
    for binding_id in (project_binding.id, other.binding_row.id):
        with pytest.raises(IntegrityError, match="fk_viewpoints_binding"):
            w.put(w.viewpoint(binding_id=binding_id))
    for revision_id in (project_revision.id, other.revision.id):
        with pytest.raises(IntegrityError, match="fk_viewpoints_image_revision"):
            w.put(w.viewpoint(image_revision_id=revision_id))


def test_update_and_delete_refused_by_trigger(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    row = w.viewpoint()
    w.put(row)
    for sql in (
        "UPDATE viewpoints SET image_sha256 = repeat('c', 64) WHERE id = :id",
        "DELETE FROM viewpoints WHERE id = :id",
    ):
        with pytest.raises(DBAPIError, match="append-only"), db_engine.begin() as conn:
            conn.execute(text(sql), {"id": row.id})
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.viewpoints.get(w.tenant, w.project, row.id) == row


def test_repository_exposes_no_update_or_delete() -> None:
    public = {n for n in dir(SqlViewpointRepository) if not n.startswith("_")}
    assert public == {"insert", "get"}

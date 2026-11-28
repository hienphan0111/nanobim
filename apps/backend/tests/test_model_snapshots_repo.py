"""Model snapshot tables and repository on real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.ports import ModelSnapshotPageRow, ModelSnapshotRow
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_model_bindings_repo import Ctx as BindingCtx
from tests.test_scopes_repo import _project

SHA = "a" * 64
NOW = datetime(2026, 11, 27, tzinfo=UTC)


class Ctx(BindingCtx):
    def __init__(self, engine: Engine) -> None:
        super().__init__(engine)
        self.binding_row = self.row("K1")
        self.store(self.binding_row)

    def snap(self, **overrides: object) -> ModelSnapshotRow:
        row = ModelSnapshotRow(
            id=uuid.uuid4(),
            tenant_id=self.tenant,
            project_id=self.project,
            binding_id=self.binding_row.id,
            session_id=uuid.uuid4(),
            document_key="K1",
            revit_build="24.1",
            epoch_start=5,
            epoch_end=5,
            scope_hash=SHA,
            scope={"categories": ["Walls"]},
            fields={"a": 1},
            state="RECEIVING",
            declared_state="COMPLETE",
            coverage={"read": []},
            element_count=3,
            page_count=2,
            content_sha256=None,
            created_at=NOW,
            completed_at=None,
            created_by=self.user,
        )
        # Tests override heterogeneous dataclass fields, which cannot share one value type.
        return replace(row, **overrides)  # type: ignore[arg-type]

    def page(self, snap: ModelSnapshotRow, index: int, **overrides: object) -> ModelSnapshotPageRow:
        row = ModelSnapshotPageRow(
            tenant_id=snap.tenant_id,
            project_id=snap.project_id,
            snapshot_id=snap.id,
            page_index=index,
            elements=[{"uniqueId": f"u{index}"}],
            element_count=1,
            body_sha256=SHA,
        )
        return replace(row, **overrides)  # type: ignore[arg-type]

    def put(self, *rows: ModelSnapshotRow) -> None:
        with SqlUnitOfWork(self.engine) as uow:
            for r in rows:
                uow.model_snapshots.insert(r)

    def put_page(self, row: ModelSnapshotPageRow) -> None:
        with SqlUnitOfWork(self.engine) as uow:
            uow.model_snapshots.insert_page(row)


def test_migration_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE snapshots_0029_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/snapshots_0029_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('model_snapshot_pages')")).scalar()
            command.downgrade(config, "0028")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('model_snapshots')")).scalar() is None
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('model_snapshots')")).scalar()
    finally:
        engine.dispose()


def test_insert_get_lock_roundtrip(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    row = w.snap()
    w.put(row)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.model_snapshots.get(w.tenant, w.project, row.id) == row
        assert uow.model_snapshots.lock_for_update(w.tenant, w.project, row.id) == row
        assert uow.model_snapshots.get(w.tenant, w.project, uuid.uuid4()) is None
        assert uow.model_snapshots.lock_for_update(w.tenant, uuid.uuid4(), row.id) is None


def test_binding_of_another_project_rejected(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    other_project = _project(db_engine, w.tenant, code="P-2")
    foreign = w.row("K2", project_id=other_project)
    w.store(foreign)
    with pytest.raises(IntegrityError, match="fk_model_snapshots_binding"):
        w.put(w.snap(binding_id=foreign.id))


@pytest.mark.parametrize(
    ("overrides", "constraint"),
    [
        ({"epoch_start": 6, "epoch_end": 5}, "ck_model_snapshots_epoch"),
        (
            {"state": "COMPLETE", "completed_at": NOW, "content_sha256": None},
            "ck_model_snapshots_completion",
        ),
        ({"state": "COMPLETE", "content_sha256": SHA}, "ck_model_snapshots_completion"),
        ({"content_sha256": SHA}, "ck_model_snapshots_completion"),
        (
            {"state": "BOGUS", "content_sha256": SHA, "completed_at": NOW},
            "ck_model_snapshots_state",
        ),
        ({"declared_state": "RECEIVING"}, "ck_model_snapshots_declared_state"),
        ({"element_count": 10001}, "ck_model_snapshots_element_count"),
        ({"page_count": 0}, "ck_model_snapshots_page_count"),
        ({"page_count": 1001}, "ck_model_snapshots_page_count"),
    ],
)
def test_snapshot_checks(db_engine: Engine, overrides: dict[str, object], constraint: str) -> None:
    w = Ctx(db_engine)
    with pytest.raises(IntegrityError, match=constraint):
        w.put(w.snap(**overrides))


def test_page_constraints(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap = w.snap()
    w.put(snap)
    w.put_page(w.page(snap, 0))
    with pytest.raises(IntegrityError, match="pk_model_snapshot_pages"):
        w.put_page(w.page(snap, 0))
    with pytest.raises(IntegrityError, match="ck_model_snapshot_pages_index"):
        w.put_page(w.page(snap, -1))
    with pytest.raises(IntegrityError, match="ck_model_snapshot_pages_element_count"):
        w.put_page(w.page(snap, 1, element_count=201))
    with pytest.raises(IntegrityError, match="fk_model_snapshot_pages_snapshot"):
        w.put_page(w.page(snap, 1, snapshot_id=uuid.uuid4()))


def test_pages_summary_and_order(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap = w.snap()
    w.put(snap)
    for i in (2, 0, 1):
        w.put_page(w.page(snap, i, element_count=i + 1))
    with SqlUnitOfWork(db_engine) as uow:
        repo = uow.model_snapshots
        assert repo.page_summary(w.tenant, w.project, snap.id) == (3, 6)
        assert [p.page_index for p in repo.iter_pages(w.tenant, w.project, snap.id)] == [0, 1, 2]
        assert repo.get_page(w.tenant, w.project, snap.id, 1) == w.page(snap, 1, element_count=2)
        assert repo.get_page(w.tenant, w.project, snap.id, 9) is None
        assert repo.page_summary(w.tenant, w.project, uuid.uuid4()) == (0, 0)


def test_iter_pages_streams_through_server_side_cursor(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap = w.snap()
    w.put(snap)
    for i in range(3):
        w.put_page(w.page(snap, i))
    open_cursors = text("SELECT count(*) FROM pg_cursors")
    with SqlUnitOfWork(db_engine) as uow:
        pages = uow.model_snapshots.iter_pages(w.tenant, w.project, snap.id)
        assert next(pages).page_index == 0
        assert uow.session.execute(open_cursors).scalar_one() == 1
        assert [p.page_index for p in pages] == [1, 2]


def test_page_of_snapshot_in_another_project_rejected(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap = w.snap()
    w.put(snap)
    other_project = _project(db_engine, w.tenant, code="P-2")
    with pytest.raises(IntegrityError, match="fk_model_snapshot_pages_snapshot"):
        w.put_page(w.page(snap, 0, project_id=other_project))
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.model_snapshots.get(uuid.uuid4(), w.project, snap.id) is None
        assert uow.model_snapshots.get(w.tenant, other_project, snap.id) is None


def test_complete_and_cascade(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    snap = w.snap()
    w.put(snap)
    w.put_page(w.page(snap, 0))
    with SqlUnitOfWork(db_engine) as uow:
        uow.model_snapshots.complete(w.tenant, w.project, snap.id, "PARTIAL", SHA, NOW)
    with SqlUnitOfWork(db_engine) as uow:
        got = uow.model_snapshots.get(w.tenant, w.project, snap.id)
    assert got is not None
    assert (got.state, got.content_sha256, got.completed_at) == ("PARTIAL", SHA, NOW)
    with db_engine.begin() as conn:
        conn.execute(text("DELETE FROM model_snapshots WHERE id = :id"), {"id": snap.id})
        assert conn.execute(text("SELECT count(*) FROM model_snapshot_pages")).scalar() == 0


def test_delete_receiving_older_than(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    old = NOW - timedelta(days=2)
    stale = w.snap(created_at=old)
    locked = w.snap(created_at=old)
    fresh = w.snap(created_at=NOW)
    done = w.snap(created_at=old, state="COMPLETE", content_sha256=SHA, completed_at=NOW)
    partial = w.snap(created_at=old, state="PARTIAL", content_sha256=SHA, completed_at=NOW)
    w.put(stale, locked, fresh, done, partial)
    cutoff = NOW - timedelta(days=1)
    with SqlUnitOfWork(db_engine) as holder:
        holder.model_snapshots.lock_for_update(w.tenant, w.project, locked.id)
        with SqlUnitOfWork(db_engine) as uow:
            assert uow.model_snapshots.delete_receiving_older_than(cutoff, 10) == 1
    with SqlUnitOfWork(db_engine) as uow:
        repo = uow.model_snapshots
        assert repo.get(w.tenant, w.project, stale.id) is None
        for kept in (locked, fresh, done, partial):
            assert repo.get(w.tenant, w.project, kept.id) is not None
        assert repo.delete_receiving_older_than(cutoff, 10) == 1
        assert repo.delete_receiving_older_than(cutoff, 10) == 0

"""Model bindings table and repository on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from queue import Queue

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.ports import ModelBindingRow, ModelIdentityTaken
from nanobim_backend.domain.models import escape_like
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_scopes_repo import _project, _tenant
from tests.test_sources_repo import World

T0 = datetime(2026, 10, 27, 0, 0, tzinfo=UTC)


def _device(engine: Engine, tenant: uuid.UUID, user: uuid.UUID) -> uuid.UUID:
    did = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO devices (device_id, tenant_id, user_id, status, adapter_lanes, "
                "credential_hash, credential_expires_at, enrolled_at, last_seen) "
                "VALUES (:d, :t, :u, 'ACTIVE', '{}', :h, now() + interval '1 day', now(), now())"
            ),
            {"d": did, "t": tenant, "u": user, "h": uuid.uuid4().bytes},
        )
    return did


class Ctx(World):
    def __init__(self, engine: Engine) -> None:
        super().__init__(engine)
        self.device = _device(engine, self.tenant, self.user)

    def row(self, key: str | None = None, **overrides: object) -> ModelBindingRow:
        row = ModelBindingRow(
            id=uuid.uuid4(),
            tenant_id=self.tenant,
            project_id=self.project,
            document_key=key or f"key-{uuid.uuid4()}",
            identity_kind="CENTRAL",
            lineage_id=uuid.uuid4(),
            display_name="Tower",
            discipline=None,
            state="CLOSED",
            revision=1,
            bound_by_user_id=self.user,
            bound_by_device_id=self.device,
            created_at=T0,
        )
        # Tests override heterogeneous dataclass fields, which cannot share one value type.
        return replace(row, **overrides)  # type: ignore[arg-type]

    def store(self, *rows: ModelBindingRow) -> None:
        with SqlUnitOfWork(self.engine) as uow:
            for r in rows:
                uow.model_bindings.insert(r)


def test_migration_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE model_bindings_0023_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/model_bindings_0023_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('model_bindings')")).scalar()
            command.downgrade(config, "0022")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('model_bindings')")).scalar() is None
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('model_bindings')")).scalar()
    finally:
        engine.dispose()


def test_insert_find_roundtrip(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    row = w.row("K1", discipline="structural")
    w.store(row)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.model_bindings.find_by_identity(w.tenant, "CENTRAL", "K1") == row
        assert uow.model_bindings.find_by_identity(w.tenant, "CLOUD", "K1") is None
        assert uow.model_bindings.find_by_identity(w.tenant, "CENTRAL", "k1") is None
        assert uow.model_bindings.find_by_identity(w.tenant, "CENTRAL", "K1 ") is None
        assert uow.model_bindings.find_by_identity(_tenant(db_engine), "CENTRAL", "K1") is None


def test_duplicate_identity_same_and_other_project(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    other_project = _project(db_engine, w.tenant, code="P-2")
    w.store(w.row("K1"))
    with pytest.raises(ModelIdentityTaken):
        w.store(w.row("K1"))
    with pytest.raises(ModelIdentityTaken):
        w.store(w.row("K1", project_id=other_project))


def test_same_key_other_tenant_or_kind_allowed(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    o = Ctx(db_engine)
    w.store(w.row("K1"))
    w.store(w.row("K1", identity_kind="CLOUD"), w.row("K1", identity_kind="STANDALONE"))
    o.store(o.row("K1"))


@pytest.mark.parametrize("other_project", [False, True])
def test_concurrent_duplicate_preserves_transaction(db_engine: Engine, other_project: bool) -> None:
    w = Ctx(db_engine)
    winner = w.row("K1")
    project = _project(db_engine, w.tenant, code="P-2") if other_project else w.project
    contender = w.row("K1", project_id=project)
    waiter_pid: Queue[int] = Queue()

    def insert_duplicate() -> ModelBindingRow | None:
        with SqlUnitOfWork(db_engine) as uow:
            uow.session.execute(text("SET LOCAL lock_timeout = '10s'"))
            waiter_pid.put(uow.session.execute(text("SELECT pg_backend_pid()")).scalar_one())
            with pytest.raises(ModelIdentityTaken):
                uow.model_bindings.insert(contender)
            # The caller must be able to classify the conflict in the same transaction.
            return uow.model_bindings.find_by_identity(w.tenant, "CENTRAL", "K1")

    with ThreadPoolExecutor(max_workers=1) as pool:
        with SqlUnitOfWork(db_engine) as holder:
            holder.model_bindings.insert(winner)
            holder_pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            inserting = pool.submit(insert_duplicate)
            pid = waiter_pid.get(timeout=10)
            deadline = time.monotonic() + 10
            with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as probe:
                while not probe.execute(
                    text("SELECT :holder = ANY(pg_blocking_pids(:waiter))"),
                    {"holder": holder_pid, "waiter": pid},
                ).scalar_one():
                    assert not inserting.done(), "duplicate insert finished without blocking"
                    assert time.monotonic() < deadline, "duplicate insert never blocked on holder"
        assert inserting.result(timeout=15) == winner
    assert _page(w) == [winner]


def test_composite_fks_reject_existing_rows_in_another_tenant(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    other = Ctx(db_engine)
    for row, constraint in (
        (w.row(project_id=other.project), "fk_model_bindings_project"),
        (w.row(bound_by_user_id=other.user), "fk_model_bindings_user"),
        (w.row(bound_by_device_id=other.device), "fk_model_bindings_device"),
    ):
        with pytest.raises(IntegrityError, match=constraint):
            w.store(row)


def test_names_never_merge_and_keys_are_exact(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    w.store(w.row("a", display_name="Same"), w.row("b", display_name="Same"))
    w.store(w.row("Key"), w.row("key"), w.row("key "))


def test_other_integrity_errors_propagate(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    row = w.row()
    w.store(row)
    with pytest.raises(IntegrityError, match="model_bindings_pkey"):
        w.store(replace(row, document_key="different-key"))
    with pytest.raises(IntegrityError, match="fk_model_bindings_project") as info:
        w.store(w.row(project_id=uuid.uuid4()))
    assert not isinstance(info.value, ModelIdentityTaken)
    with pytest.raises(IntegrityError, match="fk_model_bindings_device"):
        w.store(w.row(bound_by_device_id=uuid.uuid4()))


@pytest.mark.parametrize(
    ("overrides", "constraint"),
    [
        ({"identity_kind": "SESSION_ONLY"}, "ck_model_bindings_kind"),
        ({"state": "MATCHED"}, "ck_model_bindings_state"),
        ({"document_key": ""}, "ck_model_bindings_document_key"),
        ({"document_key": "k" * 513}, "ck_model_bindings_document_key"),
        ({"display_name": ""}, "ck_model_bindings_display_name"),
        ({"display_name": "n" * 256}, "ck_model_bindings_display_name"),
        ({"discipline": "d" * 65}, "ck_model_bindings_discipline"),
        ({"revision": 0}, "ck_model_bindings_revision"),
    ],
)
def test_check_constraints(
    db_engine: Engine, overrides: dict[str, object], constraint: str
) -> None:
    w = Ctx(db_engine)
    with pytest.raises(IntegrityError, match=constraint):
        # Parameterized cases override heterogeneous dataclass fields.
        w.store(replace(w.row(), **overrides))  # type: ignore[arg-type]


def test_limit_boundaries_accepted(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    w.store(w.row("k" * 512, display_name="n" * 255, discipline="d" * 64))
    w.store(w.row("x", display_name="n"))


def _page(w: Ctx, **kw: object) -> list[ModelBindingRow]:
    args: dict[str, object] = {"q": None, "status": None, "discipline": None, "after": None}
    args.update(kw)
    with SqlUnitOfWork(w.engine) as uow:
        # This test helper forwards heterogeneous keyword overrides to the typed port.
        return uow.model_bindings.list_page(
            w.tenant,
            w.project,
            limit=int(args.pop("limit", 10)),  # type: ignore[call-overload]
            **args,  # type: ignore[arg-type]
        )


def _walk(w: Ctx, limit: int, **filters: object) -> list[ModelBindingRow]:
    out: list[ModelBindingRow] = []
    after = None
    for _ in range(20):
        page = _page(w, limit=limit, after=after, **filters)
        items = page[:limit]
        out += items
        if len(page) <= limit:
            return out
        after = (items[-1].created_at, items[-1].id)
    raise AssertionError("pagination did not terminate")


def test_keyset_pages_with_identical_created_at(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    other_project = _project(db_engine, w.tenant, code="P-2")
    rows = [w.row() for _ in range(5)]
    w.store(*rows, w.row(project_id=other_project))
    o = Ctx(db_engine)
    o.store(o.row())
    expected = sorted(rows, key=lambda r: (r.created_at, r.id), reverse=True)
    assert _walk(w, 2) == expected
    assert len(_page(w, limit=3)) == 4  # limit + 1 so the caller can build nextCursor


def test_order_is_newest_first(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    old, new = w.row(created_at=T0), w.row(created_at=T0 + timedelta(hours=1))
    w.store(old, new)
    assert _page(w) == [new, old]


def test_q_is_literal_and_case_insensitive(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    hit = w.row(display_name="Tower 50%_x east")
    w.store(hit, w.row(display_name="500x"), w.row(display_name="50a_x"))
    assert _page(w, q="50%_x") == [hit]
    assert _page(w, q="TOWER") == [hit]
    assert _page(w, q="\\") == []


def test_status_and_discipline_filters_never_yield_empty_middle_page(db_engine: Engine) -> None:
    w = Ctx(db_engine)
    match = [w.row(discipline="mep", created_at=T0 + timedelta(minutes=i)) for i in (0, 5, 10)]
    w.store(*match, *[w.row(created_at=T0 + timedelta(minutes=i)) for i in (1, 2, 3, 6, 7)])
    expected = list(reversed(match))
    assert _walk(w, 1, discipline="mep") == expected
    assert _walk(w, 1, status="CLOSED", discipline="mep") == expected
    assert _page(w, status="MATCHED") == []


def test_escape_like() -> None:
    assert escape_like("a\\b%c_d") == "a\\\\b\\%c\\_d"

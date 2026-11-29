"""Project references and approval records on real PostgreSQL."""

from __future__ import annotations

import threading
import uuid
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from nanobim_backend.app.messages import (
    MESSAGES,
    REFERENCE_CODE_CONFLICT,
    REFERENCE_REVISION_MISMATCH,
    REFERENCE_STATE_INVALID,
)
from nanobim_backend.app.ports import (
    ApprovalRecordRow,
    ReferenceCodeTaken,
    ReferenceFilters,
    ReferenceRow,
)
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.references_repo import _INSERT
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_documents_repo import _source
from tests.test_scopes_repo import _project, _tenant
from tests.test_sources_repo import World

T0 = datetime(2026, 10, 23, 0, 0, tzinfo=UTC)


def _ref(
    w: World,
    source_id: uuid.UUID,
    code: str = "R-1",
    state: str = "IN_REVIEW",
    created_at: datetime = T0,
    **overrides: object,
) -> ReferenceRow:
    row = ReferenceRow(
        id=uuid.uuid4(),
        tenant_id=w.tenant,
        project_id=w.project,
        source_revision_id=source_id,
        code=code,
        code_normalized=code.strip().casefold(),
        title="Eurocode 2",
        category="standard",
        discipline=None,
        owner_id=w.user,
        effective_date=None,
        state=state,
        revision=1,
        archive_reason="obsolete" if state == "ARCHIVED" else None,
        created_by=w.user,
        created_at=created_at,
        updated_at=created_at,
    )
    # Tests override heterogeneous dataclass fields, which cannot share one keyword value type.
    return replace(row, **overrides)  # type: ignore[arg-type]


def _store(w: World, row: ReferenceRow) -> None:
    with SqlUnitOfWork(w.engine) as uow:
        uow.references.insert(row)


def test_migration_roundtrip_and_single_head(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE references_0019_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/references_0019_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('project_references')")).scalar()
            command.downgrade(config, "0018")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('project_references')")).scalar() is None
            assert conn.execute(text("SELECT to_regclass('approval_records')")).scalar() is None
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('approval_records')")).scalar()
    finally:
        engine.dispose()
    from alembic.script import ScriptDirectory

    assert ScriptDirectory.from_config(config).get_heads() == ["0032"]


def test_insert_get_lock_roundtrip(db_engine: Engine) -> None:
    w = World(db_engine)
    row = _ref(w, _source(w).id, discipline="structural")
    _store(w, row)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.references.get(w.tenant, w.project, row.id) == row
        assert uow.references.lock(w.tenant, w.project, row.id) == row
        assert uow.references.get(_tenant(db_engine), w.project, row.id) is None
        assert uow.references.lock(w.tenant, uuid.uuid4(), row.id) is None


def test_composite_fks_reject_foreign_scope(db_engine: Engine) -> None:
    w = World(db_engine)
    other_project = _project(db_engine, w.tenant, code="P-2")
    other = World(db_engine)
    foreign_sources = (_source(w, project=other_project).id, _source(other).id)
    for source_id in foreign_sources:
        with pytest.raises(IntegrityError) as info, SqlUnitOfWork(db_engine) as uow:
            uow.references.insert(_ref(w, source_id))
        assert not isinstance(info.value, ReferenceCodeTaken)
        assert "fk_project_references_source" in str(info.value)
    with pytest.raises(IntegrityError, match="fk_project_references_owner"):
        _store(w, _ref(w, _source(w).id, owner_id=other.user))


def test_open_code_unique_normalized(db_engine: Engine) -> None:
    w = World(db_engine)
    _store(w, _ref(w, _source(w).id, code="Abc-1"))
    with pytest.raises(ReferenceCodeTaken):
        _store(w, _ref(w, _source(w).id, code="  aBC-1 ", state="DRAFT"))
    # a closed reference with the same code does not count
    _store(w, _ref(w, _source(w).id, code="Abc-1", state="ARCHIVED"))
    _store(w, _ref(w, _source(w).id, code="Abc-1", state="SUPERSEDED"))


def test_open_alongside_active_but_two_active_rejected(db_engine: Engine) -> None:
    w = World(db_engine)
    _store(w, _ref(w, _source(w).id, code="A-1", state="APPROVED_ACTIVE"))
    _store(w, _ref(w, _source(w).id, code="A-1", state="IN_REVIEW"))
    with pytest.raises(ReferenceCodeTaken):
        _store(w, _ref(w, _source(w).id, code="a-1", state="APPROVED_ACTIVE"))


def test_other_integrity_errors_propagate(db_engine: Engine) -> None:
    w = World(db_engine)
    with pytest.raises(IntegrityError, match="ck_project_references_category"):
        _store(w, _ref(w, _source(w).id, category="memo"))
    with pytest.raises(IntegrityError, match="ck_project_references_archive_reason"):
        _store(w, _ref(w, _source(w).id, state="ARCHIVED", archive_reason=None))


@pytest.mark.parametrize(
    "title", ["uq_project_references_open_code", "uq_project_references_active_code"]
)
def test_index_name_in_row_does_not_mask_other_integrity_errors(
    db_engine: Engine, title: str
) -> None:
    w = World(db_engine)
    with pytest.raises(IntegrityError, match="ck_project_references_category"):
        _store(w, _ref(w, _source(w).id, title=title, category="memo"))


def test_concurrent_inserts_of_one_open_code(db_engine: Engine) -> None:
    w = World(db_engine)
    rows = [_ref(w, _source(w).id, code="C-1"), _ref(w, _source(w).id, code="c-1")]
    barrier = threading.Barrier(2)
    results: list[str] = []

    def run(row: ReferenceRow) -> None:
        barrier.wait(timeout=10)
        try:
            with SqlUnitOfWork(db_engine) as uow:
                uow.references.insert(row)
            results.append("ok")
        except ReferenceCodeTaken:
            results.append("taken")

    threads = [threading.Thread(target=run, args=(r,)) for r in rows]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert sorted(results) == ["ok", "taken"]


def test_approval_records_append_only(db_engine: Engine) -> None:
    w = World(db_engine)
    ref = _ref(w, _source(w).id)
    _store(w, ref)
    record = ApprovalRecordRow(
        id=uuid.uuid4(),
        tenant_id=w.tenant,
        project_id=w.project,
        resource_id=ref.id,
        revision_id=ref.source_revision_id,
        decision="APPROVE",
        note="ok",
        actor_id=w.user,
        created_at=T0,
    )
    with SqlUnitOfWork(db_engine) as uow:
        uow.references.append_approval(record)
    for sql in (
        "UPDATE approval_records SET note = 'x'",
        "DELETE FROM approval_records",
    ):
        with pytest.raises(DBAPIError, match="append-only"), SqlUnitOfWork(db_engine) as uow:
            uow.session.execute(text(sql))
    with (
        pytest.raises(IntegrityError, match="ck_approval_records_decision"),
        SqlUnitOfWork(db_engine) as uow,
    ):
        uow.references.append_approval(replace(record, id=uuid.uuid4(), decision="MAYBE"))
    with SqlUnitOfWork(db_engine) as uow:
        count = uow.session.execute(
            text("SELECT count(*) FROM approval_records WHERE resource_id = :r"), {"r": ref.id}
        ).scalar()
    assert count == 1


def test_list_keyset_filters_and_isolation(db_engine: Engine) -> None:
    w = World(db_engine)
    rows = []
    for i in range(5):
        at = T0 if i < 3 else T0 + timedelta(minutes=i)
        rows.append(_ref(w, _source(w).id, code=f"L-{i}", created_at=at))
    for row in rows:
        _store(w, row)
    other_project = _project(w.engine, w.tenant, code="P-9")
    _store(
        w,
        _ref(w, _source(w, project=other_project).id, code="L-X", project_id=other_project),
    )
    expected = sorted((r.created_at, r.id) for r in rows)
    seen: list[tuple[datetime, uuid.UUID]] = []
    after = None
    with SqlUnitOfWork(db_engine) as uow:
        while page := uow.references.list(w.tenant, w.project, ReferenceFilters(), after, 2):
            seen += [(r.created_at, r.id) for r in page]
            after = seen[-1]
    assert seen == expected


def test_list_q_literal_state_and_discipline(db_engine: Engine) -> None:
    w = World(db_engine)
    pct = _ref(w, _source(w).id, code="P%1", discipline="mep", title="Guide")
    under = _ref(w, _source(w).id, code="U_1", title="Other")
    plain = _ref(w, _source(w).id, code="UX1", title="Plain", state="DRAFT")
    for r in (pct, under, plain):
        _store(w, r)

    def ids(**kw: str) -> set[uuid.UUID]:
        with SqlUnitOfWork(db_engine) as uow:
            rows = uow.references.list(w.tenant, w.project, ReferenceFilters(**kw), None, 50)
        return {r.id for r in rows}

    assert ids(q="%") == {pct.id}
    assert ids(q="_") == {under.id}
    assert ids(q="plain") == {plain.id}
    assert ids(state="DRAFT") == {plain.id}
    assert ids(discipline="mep") == {pct.id}


def test_set_state_bumps_revision_and_rejects_stale(db_engine: Engine) -> None:
    w = World(db_engine)
    row = _ref(w, _source(w).id, created_at=T0 - timedelta(days=30))
    _store(w, row)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.references.set_state(w.tenant, w.project, row.id, 7, "APPROVED_ACTIVE") is None
        unchanged = uow.references.get(w.tenant, w.project, row.id)
        assert unchanged == row
        done = uow.references.set_state(w.tenant, w.project, row.id, 1, "ARCHIVED", "obsolete")
        assert done is not None
        assert (done.state, done.revision, done.archive_reason) == ("ARCHIVED", 2, "obsolete")
        assert done.updated_at > row.updated_at


def test_lock_active_by_code_excludes_self(db_engine: Engine) -> None:
    w = World(db_engine)
    active = _ref(w, _source(w).id, code="K-1", state="APPROVED_ACTIVE")
    review = _ref(w, _source(w).id, code="K-1")
    _store(w, active)
    _store(w, review)
    with SqlUnitOfWork(db_engine) as uow:
        found = uow.references.lock_active_by_code(w.tenant, w.project, "k-1", review.id)
        assert found == active
        assert uow.references.lock_active_by_code(w.tenant, w.project, "k-1", active.id) is None


def test_messages_cataloged() -> None:
    for code in (REFERENCE_CODE_CONFLICT, REFERENCE_STATE_INVALID, REFERENCE_REVISION_MISMATCH):
        assert MESSAGES[code].strip()


def test_insert_statement_columns_match_row() -> None:
    assert ":code_normalized" in str(_INSERT)

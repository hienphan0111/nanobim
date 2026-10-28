"""basis_versions and basis_approval_records on real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import replace
from datetime import UTC, date, datetime

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from nanobim_backend.app.ports import ApprovalRecordRow, BasisVersionRow
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import project
from tests.test_documents_repo import _source
from tests.test_references_repo import _ref, _store
from tests.test_scopes_repo import _project, _tenant
from tests.test_sources_repo import World

T0 = datetime(2026, 10, 28, tzinfo=UTC)


def _basis(
    w: World, sequence: int = 1, state: str = "IN_REVIEW", **over: object
) -> BasisVersionRow:
    row = BasisVersionRow(
        id=uuid.uuid4(),
        tenant_id=w.tenant,
        project_id=w.project,
        sequence=sequence,
        source_revision_ids=[uuid.uuid4()],
        assumptions="a",
        effective_date=date(2026, 10, 28),
        created_by=w.user,
        created_at=T0,
        state=state,
        revision=1,
        updated_at=T0,
    )
    # Test overrides span several field types; replace validates the field names at runtime.
    return replace(row, **over)  # type: ignore[arg-type]


def _store_basis(w: World, row: BasisVersionRow) -> None:
    with SqlUnitOfWork(w.engine) as uow:
        uow.basis.insert(row)


def _sql(engine: Engine, sql: str, **params: object) -> None:
    with SqlUnitOfWork(engine) as uow:
        uow.session.execute(text(sql), params)


@pytest.mark.parametrize(
    "assignment",
    [
        "source_revision_ids = ARRAY[gen_random_uuid()]",
        "assumptions = 'changed'",
        "assumptions = NULL",
        "effective_date = '2020-01-01'",
        "sequence = 99",
        "created_by = gen_random_uuid()",
    ],
)
def test_content_columns_are_immutable(db_engine: Engine, assignment: str) -> None:
    w = World(db_engine)
    row = _basis(w)
    _store_basis(w, row)
    with pytest.raises(DBAPIError, match="immutable"):
        _sql(db_engine, f"UPDATE basis_versions SET {assignment} WHERE id = :i", i=row.id)


def test_lifecycle_columns_update_and_delete_raises(db_engine: Engine) -> None:
    w = World(db_engine)
    row = _basis(w)
    _store_basis(w, row)
    _sql(
        db_engine,
        "UPDATE basis_versions SET state = 'REJECTED', revision = 2, updated_at = now() "
        "WHERE id = :i",
        i=row.id,
    )
    with SqlUnitOfWork(db_engine) as uow:
        state, revision = uow.session.execute(
            text("SELECT state, revision FROM basis_versions WHERE id = :i"), {"i": row.id}
        ).one()
    assert (state, revision) == ("REJECTED", 2)
    with pytest.raises(DBAPIError, match="never deleted"):
        _sql(db_engine, "DELETE FROM basis_versions WHERE id = :i", i=row.id)


def test_one_active_per_project_and_check_constraints(db_engine: Engine) -> None:
    w = World(db_engine)
    _store_basis(w, _basis(w, 1, "APPROVED_ACTIVE"))
    _store_basis(w, _basis(w, 2, "SUPERSEDED"))
    with pytest.raises(IntegrityError, match="uq_basis_versions_active"):
        _store_basis(w, _basis(w, 3, "APPROVED_ACTIVE"))
    with pytest.raises(IntegrityError, match="uq_basis_versions_seq"):
        _store_basis(w, _basis(w, 2))
    with pytest.raises(IntegrityError, match="ck_basis_versions_state"):
        _store_basis(w, _basis(w, 4, "ARCHIVED"))
    with pytest.raises(IntegrityError, match="ck_basis_versions_revision"):
        _store_basis(w, _basis(w, 5, revision=0))


def test_composite_fks_reject_foreign_tenant(db_engine: Engine) -> None:
    w = World(db_engine)
    other = _tenant(db_engine)
    other_project = _project(db_engine, other)
    with pytest.raises(IntegrityError, match="fk_basis_versions_project"):
        _store_basis(w, _basis(w, project_id=other_project))
    with pytest.raises(IntegrityError, match="fk_basis_versions_project"):
        _store_basis(w, _basis(w, tenant_id=other))


def test_next_sequence_and_list_page_descending(db_engine: Engine) -> None:
    w = World(db_engine)
    other = World(db_engine)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.basis.next_sequence(w.tenant, w.project) == 1
    for seq in (1, 2, 3):
        _store_basis(w, _basis(w, seq))
    _store_basis(other, _basis(other, 7))
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.basis.next_sequence(w.tenant, w.project) == 4
        first = uow.basis.list_page(w.tenant, w.project, None, 2)
        rest = uow.basis.list_page(w.tenant, w.project, 2, 5)
    assert [r.sequence for r in first] == [3, 2]
    assert [r.sequence for r in rest] == [1]


def test_lock_active_references_only_active_in_project_in_id_order(db_engine: Engine) -> None:
    w = World(db_engine)
    s1, s2, s3 = (_source(w).id for _ in range(3))
    foreign_project = project(db_engine, w.tenant)
    s4 = _source(w, foreign_project).id
    refs = [
        _ref(w, s1, "A", "APPROVED_ACTIVE"),
        _ref(w, s2, "B", "IN_REVIEW"),
        _ref(w, s3, "C", "APPROVED_ACTIVE"),
    ]
    for ref in refs:
        _store(w, ref)
    with SqlUnitOfWork(db_engine) as uow:
        uow.session.execute(text("SELECT 1"))
        found = uow.basis.lock_active_references_for_sources(w.tenant, w.project, [s3, s2, s1, s4])
    assert [f.id for f in found] == sorted([refs[0].id, refs[2].id])
    assert {f.source_revision_id for f in found} == {s1, s3}


def test_basis_approval_records_append_only(db_engine: Engine) -> None:
    w = World(db_engine)
    row = _basis(w)
    _store_basis(w, row)
    record = ApprovalRecordRow(
        id=uuid.uuid4(),
        tenant_id=w.tenant,
        project_id=w.project,
        resource_id=row.id,
        revision_id=row.id,
        decision="APPROVE",
        note=None,
        actor_id=w.user,
        created_at=T0,
    )
    with SqlUnitOfWork(db_engine) as uow:
        uow.basis.insert_approval_record(record)
    for sql in (
        "UPDATE basis_approval_records SET note = 'x'",
        "DELETE FROM basis_approval_records",
    ):
        with pytest.raises(DBAPIError, match="append-only"):
            _sql(db_engine, sql)
    bad_decision = replace(record, id=uuid.uuid4(), decision="MAYBE")
    orphan = replace(record, id=uuid.uuid4(), resource_id=uuid.uuid4())
    for bad, constraint in (
        (bad_decision, "ck_basis_approval_records_decision"),
        (orphan, "fk_basis_approval_records_resource"),
    ):
        with (
            pytest.raises(IntegrityError, match=constraint),
            SqlUnitOfWork(db_engine) as uow,
        ):
            uow.basis.insert_approval_record(bad)

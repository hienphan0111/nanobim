"""Family catalog tables and repository on real PostgreSQL."""

from __future__ import annotations

import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.ports import FamilyFilters, FamilyRow
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_scopes_repo import _tenant


def _rev(
    engine: Engine,
    tenant: uuid.UUID,
    name: str,
    *,
    family_id: uuid.UUID | None = None,
    catalog_id: uuid.UUID | None = None,
    category: str = "Doors",
    discipline: str | None = None,
    qa_state: str = "APPROVED",
    revit_major: int = 2024,
    is_current: bool = True,
    types: tuple[tuple[uuid.UUID, str], ...] = (),
) -> uuid.UUID:
    rid = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO family_revisions (tenant_id, id, family_id, catalog_id, name, "
                "category, discipline, qa_state, revit_major, is_current) VALUES "
                "(:t, :id, :f, :c, :n, :cat, :d, :q, :m, :cur)"
            ),
            {
                "t": tenant,
                "id": rid,
                "f": family_id or uuid.uuid4(),
                "c": catalog_id or uuid.uuid4(),
                "n": name,
                "cat": category,
                "d": discipline,
                "q": qa_state,
                "m": revit_major,
                "cur": is_current,
            },
        )
        for tid, tname in types:
            conn.execute(
                text(
                    "INSERT INTO family_types (tenant_id, id, family_revision_id, name) "
                    "VALUES (:t, :id, :r, :n)"
                ),
                {"t": tenant, "id": tid, "r": rid, "n": tname},
            )
    return rid


def _list(
    engine: Engine,
    tenant: uuid.UUID,
    filters: FamilyFilters | None = None,
    after: tuple[str, uuid.UUID] | None = None,
    limit: int = 50,
) -> list[FamilyRow]:
    with SqlUnitOfWork(engine) as uow:
        return list(uow.families.list_page(tenant, filters or FamilyFilters(), after, limit).rows)


def _ids(rows: list[FamilyRow]) -> set[uuid.UUID]:
    return {r.id for r in rows}


def test_migration_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE family_0026_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/family_0026_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('family_types')")).scalar()
            command.downgrade(config, "0025")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('family_revisions')")).scalar() is None
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('family_revisions')")).scalar()
    finally:
        engine.dispose()


@pytest.mark.parametrize(("qa_state", "revit_major"), [("DONE", 2024), ("APPROVED", 2019)])
def test_check_constraints(db_engine: Engine, qa_state: str, revit_major: int) -> None:
    t = _tenant(db_engine)
    with pytest.raises(IntegrityError):
        _rev(db_engine, t, "X", qa_state=qa_state, revit_major=revit_major)


def test_single_current_revision_per_family(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    fam = uuid.uuid4()
    _rev(db_engine, t, "A", family_id=fam)
    _rev(db_engine, t, "A", family_id=fam, is_current=False)
    with pytest.raises(IntegrityError):
        _rev(db_engine, t, "A", family_id=fam)


def test_type_cannot_reference_other_tenant_revision(db_engine: Engine) -> None:
    t, other = _tenant(db_engine), _tenant(db_engine)
    rid = _rev(db_engine, t, "Mine")
    with pytest.raises(IntegrityError), db_engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO family_types (tenant_id, id, family_revision_id, name) "
                "VALUES (:t, :id, :r, 'x')"
            ),
            {"t": other, "id": uuid.uuid4(), "r": rid},
        )


def test_isolation_and_non_current(db_engine: Engine) -> None:
    t, other = _tenant(db_engine), _tenant(db_engine)
    mine = _rev(db_engine, t, "Mine")
    _rev(db_engine, other, "Theirs")
    _rev(db_engine, t, "Old", is_current=False)
    assert _ids(_list(db_engine, t)) == {mine}


def test_each_filter_and_combination(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    cat, other_cat = uuid.uuid4(), uuid.uuid4()
    ty = uuid.uuid4()
    a = _rev(db_engine, t, "Door A", catalog_id=cat, discipline="architecture", types=((ty, "T1"),))
    b = _rev(db_engine, t, "Door B", catalog_id=other_cat, qa_state="PENDING", discipline="mep")
    c = _rev(db_engine, t, "Window", catalog_id=cat)

    def ids(filters: FamilyFilters) -> set[uuid.UUID]:
        return _ids(_list(db_engine, t, filters))

    assert ids(FamilyFilters(q="door")) == {a, b}
    assert ids(FamilyFilters(status="PENDING")) == {b}
    assert ids(FamilyFilters(discipline="mep")) == {b}
    assert ids(FamilyFilters(discipline="MEP")) == set()
    assert ids(FamilyFilters(catalog_id=cat)) == {a, c}
    assert ids(FamilyFilters(type_id=ty)) == {a}
    assert ids(FamilyFilters(catalog_id=cat, type_id=ty, q="DOOR")) == {a}
    assert ids(FamilyFilters(catalog_id=other_cat, type_id=ty, q="door")) == set()


def test_type_id_other_tenant_or_non_current(db_engine: Engine) -> None:
    t, other = _tenant(db_engine), _tenant(db_engine)
    old_ty, foreign_ty = uuid.uuid4(), uuid.uuid4()
    _rev(db_engine, t, "Old", is_current=False, types=((old_ty, "T"),))
    _rev(db_engine, other, "Foreign", types=((foreign_ty, "T"),))
    assert _list(db_engine, t, FamilyFilters(type_id=old_ty)) == []
    assert _list(db_engine, t, FamilyFilters(type_id=foreign_ty)) == []


def test_q_only_matches_name(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    _rev(db_engine, t, "Alpha", category="Furniture", types=((uuid.uuid4(), "Zeta"),))
    assert _list(db_engine, t, FamilyFilters(q="Furniture")) == []
    assert _list(db_engine, t, FamilyFilters(q="Zeta")) == []


def test_q_case_insensitive_and_literal_wildcards(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    flush = _rev(db_engine, t, "Single-Flush DOOR")
    pct = _rev(db_engine, t, "50% Rated")
    und = _rev(db_engine, t, "a_b")
    _rev(db_engine, t, "axb")
    rows = _list(db_engine, t, FamilyFilters(q="door"))
    assert [(r.id, r.name) for r in rows] == [(flush, "Single-Flush DOOR")]
    assert _ids(_list(db_engine, t, FamilyFilters(q="%"))) == {pct}
    assert _ids(_list(db_engine, t, FamilyFilters(q="_"))) == {und}
    assert _ids(_list(db_engine, t, FamilyFilters(q="a_b"))) == {und}


def test_types_ordered_and_attached_per_revision(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    ids = sorted(uuid.uuid4() for _ in range(4))
    r1 = _rev(db_engine, t, "One", types=((ids[1], "B"), (ids[0], "B"), (ids[2], "A")))
    r2 = _rev(db_engine, t, "Two", types=((ids[3], "B"),))
    rows = {r.id: r for r in _list(db_engine, t)}
    assert [(x.id, x.name) for x in rows[r1].types] == [(ids[2], "A"), (ids[0], "B"), (ids[1], "B")]
    assert [(x.id, x.name) for x in rows[r2].types] == [(ids[3], "B")]


def test_paging_walks_every_family_once(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    names = ["b", "A", "c", "B", "a", "D", "d", "e", "E", "f", "F", "g"]
    revs = {_rev(db_engine, t, n, types=((uuid.uuid4(), "T"),)): n for n in names}
    seen: list[FamilyRow] = []
    after = None
    while True:
        with SqlUnitOfWork(db_engine) as uow:
            page = uow.families.list_page(t, FamilyFilters(), after, 5)
        assert len(page.rows) <= 5
        seen.extend(page.rows)
        if page.next_position is None:
            break
        assert page.next_position == (page.rows[-1].name.lower(), page.rows[-1].family_id)
        after = page.next_position
    assert sorted(r.id for r in seen) == sorted(revs)
    keys = [(r.name.lower(), r.family_id) for r in seen]
    assert keys == sorted(keys)
    assert all(len(r.types) == 1 for r in seen)

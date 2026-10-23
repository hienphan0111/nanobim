"""Design documents and document revisions on real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.ports import (
    DesignDocumentRow,
    DocumentCodeTaken,
    DocumentFilters,
    DocumentRevisionLabelTaken,
    DocumentRevisionRow,
    SourceRevisionRow,
)
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.documents_repo import _INSERT_DOCUMENT, _INSERT_REVISION
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sources_repo import _INSERT_REVISION as _INSERT_SOURCE_REVISION
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_scopes_repo import _project, _tenant
from tests.test_sources_repo import World, _asset, _intent, _revision

T0 = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)


def _source(
    w: World, project: uuid.UUID | None = None, manifest: dict[str, object] | None = None
) -> SourceRevisionRow:
    """Store a source revision; optionally in another project of the same tenant."""
    intent = _intent(w.tenant, project or w.project, w.user)
    asset = _asset(intent, None)
    rev = replace(_revision(intent, asset.id), page_manifest=manifest)
    with SqlUnitOfWork(w.engine) as uow:
        uow.sources.insert_asset_with_revision(asset, rev)
    return rev


def _doc(
    w: World,
    source_id: uuid.UUID,
    code: str = "D-1",
    created_at: datetime = T0,
    project: uuid.UUID | None = None,
    tenant: uuid.UUID | None = None,
    kind: str = "PDF",
) -> tuple[DesignDocumentRow, DocumentRevisionRow]:
    doc_id, rev_id = uuid.uuid4(), uuid.uuid4()
    t, p = tenant or w.tenant, project or w.project
    doc = DesignDocumentRow(
        id=doc_id,
        tenant_id=t,
        project_id=p,
        code=code,
        name="Plan",
        kind=kind,
        owner_id=w.user,
        calc_run_id=None,
        current_revision_id=rev_id,
        revision=1,
        created_by=w.user,
        created_at=created_at,
        updated_at=created_at,
    )
    rev = DocumentRevisionRow(
        id=rev_id,
        tenant_id=t,
        project_id=p,
        document_id=doc_id,
        source_revision_id=source_id,
        revision_label="A",
        created_at=created_at,
    )
    return doc, rev


def _store(w: World, doc: DesignDocumentRow, rev: DocumentRevisionRow) -> None:
    with SqlUnitOfWork(w.engine) as uow:
        uow.documents.insert_document_with_first_revision(doc, rev)


def test_insert_and_get_with_page_count(db_engine: Engine) -> None:
    w = World(db_engine)
    src = _source(w, manifest={"pages": [{"index": 1}, {"index": 2}]})
    doc, rev = _doc(w, src.id)
    _store(w, doc, rev)
    with SqlUnitOfWork(db_engine) as uow:
        view = uow.documents.get_document(w.tenant, w.project, doc.id)
        assert view is not None
        assert view.document == doc
        assert (view.source_revision_id, view.source_state, view.page_count) == (
            src.id,
            "QUARANTINED",
            2,
        )
        revision = uow.documents.get_document_revision(w.tenant, w.project, rev.id)
        assert revision is not None
        assert revision.revision == rev
        assert revision.sha256 == src.sha256
        assert revision.asset_id == src.asset_id
        assert revision.page_manifest == {"pages": [{"index": 1}, {"index": 2}]}
        assert uow.documents.get_document(_tenant(db_engine), w.project, doc.id) is None
        assert uow.documents.get_document_revision(_tenant(db_engine), w.project, rev.id) is None


def test_page_count_none_without_manifest(db_engine: Engine) -> None:
    w = World(db_engine)
    doc, rev = _doc(w, _source(w).id)
    _store(w, doc, rev)
    with SqlUnitOfWork(db_engine) as uow:
        view = uow.documents.get_document(w.tenant, w.project, doc.id)
        assert view is not None and view.page_count is None
        revision = uow.documents.get_document_revision(w.tenant, w.project, rev.id)
        assert revision is not None and revision.page_manifest is None


def test_dangling_current_revision_fails_at_commit(db_engine: Engine) -> None:
    w = World(db_engine)
    doc, _ = _doc(w, _source(w).id)
    with (
        pytest.raises(IntegrityError, match="fk_design_documents_current_revision"),
        SqlUnitOfWork(db_engine) as uow,
    ):
        uow.session.execute(_INSERT_DOCUMENT, vars(doc))


def test_revision_source_in_other_project_or_tenant_rejected(db_engine: Engine) -> None:
    w = World(db_engine)
    other_project = _project(db_engine, w.tenant, code="P-2")
    foreign = _source(w, project=other_project)
    doc, rev = _doc(w, foreign.id)
    with (
        pytest.raises(IntegrityError, match="fk_document_revisions_source"),
        SqlUnitOfWork(db_engine) as uow,
    ):
        uow.documents.insert_document_with_first_revision(doc, rev)
    other = World(db_engine)
    doc, rev = _doc(w, _source(other).id)
    with (
        pytest.raises(IntegrityError, match="fk_document_revisions_source"),
        SqlUnitOfWork(db_engine) as uow,
    ):
        uow.documents.insert_document_with_first_revision(doc, rev)


def test_duplicate_code_per_project(db_engine: Engine) -> None:
    w = World(db_engine)
    other_project = _project(db_engine, w.tenant, code="P-2")
    _store(w, *_doc(w, _source(w).id, code="D-1"))
    with pytest.raises(DocumentCodeTaken), SqlUnitOfWork(db_engine) as uow:
        uow.documents.insert_document_with_first_revision(*_doc(w, _source(w).id, code="D-1"))
    _store(w, *_doc(w, _source(w, other_project).id, code="D-1", project=other_project))


def test_duplicate_revision_label_rejected(db_engine: Engine) -> None:
    w = World(db_engine)
    doc, rev = _doc(w, _source(w).id)
    _store(w, doc, rev)
    dup = DocumentRevisionRow(
        id=uuid.uuid4(),
        tenant_id=w.tenant,
        project_id=w.project,
        document_id=doc.id,
        source_revision_id=rev.source_revision_id,
        revision_label="A",
        created_at=T0,
    )
    with (
        pytest.raises(IntegrityError, match="uq_document_revisions_label"),
        SqlUnitOfWork(db_engine) as uow,
    ):
        uow.session.execute(_INSERT_REVISION, vars(dup))


def test_list_keyset_with_equal_timestamps(db_engine: Engine) -> None:
    w = World(db_engine)
    docs = []
    for i in range(5):
        # three share a timestamp, so the id breaks the tie
        at = T0 if i < 3 else T0 + timedelta(minutes=i)
        doc, rev = _doc(w, _source(w).id, code=f"D-{i}", created_at=at)
        _store(w, doc, rev)
        docs.append(doc)
    _store(w, *_doc(w, _source(w).id, code="K", kind="DRAWING", created_at=T0))
    expected = sorted((d.created_at, d.id) for d in docs)
    seen: list[tuple[datetime, uuid.UUID]] = []
    after = None
    with SqlUnitOfWork(db_engine) as uow:
        while True:
            page = uow.documents.list_documents(
                w.tenant, w.project, DocumentFilters(kind="PDF"), after, 2
            )
            if not page:
                break
            seen += [(v.document.created_at, v.document.id) for v in page]
            after = seen[-1]
        assert seen == expected
        everything = uow.documents.list_documents(w.tenant, w.project, DocumentFilters(), None, 50)
        assert len(everything) == 6
        by_state = DocumentFilters(source_states=["READY"])
        assert uow.documents.list_documents(w.tenant, w.project, by_state, None, 50) == []
        assert (
            uow.documents.list_documents(_tenant(db_engine), w.project, DocumentFilters(), None, 5)
            == []
        )


def test_migration_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE documents_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/documents_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            command.downgrade(config, "0016")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('design_documents')")).scalar() is None
            assert conn.execute(text("SELECT to_regclass('source_revisions')")).scalar() is not None
            command.upgrade(config, "head")
            conn.commit()
    finally:
        engine.dispose()


def test_current_revision_of_foreign_scope_or_document_rejected(db_engine: Engine) -> None:
    w = World(db_engine)
    other_project = _project(db_engine, w.tenant, code="P-2")
    other_world = World(db_engine)
    foreign_tenant = _doc(other_world, _source(other_world).id, code="F-1")
    foreign_project = _doc(w, _source(w, other_project).id, code="F-2", project=other_project)
    foreign_document = _doc(w, _source(w).id, code="F-3")
    for foreign_doc, foreign_rev in (foreign_tenant, foreign_project, foreign_document):
        _store(
            other_world if foreign_doc.tenant_id == other_world.tenant else w,
            foreign_doc,
            foreign_rev,
        )
        local, _ = _doc(w, _source(w).id, code=f"L-{foreign_doc.code}")
        local = replace(local, current_revision_id=foreign_rev.id)
        with (
            pytest.raises(IntegrityError, match="fk_design_documents_current_revision"),
            SqlUnitOfWork(db_engine) as uow,
        ):
            uow.session.execute(_INSERT_DOCUMENT, vars(local))


def _next_revision(
    w: World, doc: DesignDocumentRow, source_id: uuid.UUID, label: str, **extra: object
) -> DocumentRevisionRow:
    return DocumentRevisionRow(
        id=uuid.uuid4(),
        tenant_id=w.tenant,
        project_id=w.project,
        document_id=doc.id,
        source_revision_id=source_id,
        revision_label=label,
        created_at=T0 + timedelta(hours=1),
        **extra,  # type: ignore[arg-type]
    )


def _document_state(engine: Engine, doc_id: uuid.UUID) -> tuple[uuid.UUID, int, datetime]:
    with engine.connect() as conn:
        row = conn.execute(
            text(
                "SELECT current_revision_id, revision, updated_at FROM design_documents "
                "WHERE id = :id"
            ),
            {"id": doc_id},
        ).one()
    return row.current_revision_id, row.revision, row.updated_at


def test_append_moves_current_revision_and_bumps_revision(db_engine: Engine) -> None:
    w = World(db_engine)
    src = _source(w)
    doc, first = _doc(w, src.id)
    _store(w, doc, first)
    new = _next_revision(
        w,
        doc,
        _source(w).id,
        "B",
        owner_id=w.user,
        effective_date=T0.date(),
        external_url="https://example.com/x",
        created_by=w.user,
    )
    now = T0 + timedelta(days=1)
    with SqlUnitOfWork(db_engine) as uow:
        locked = uow.documents.lock_document(w.tenant, w.project, doc.id)
        assert locked == doc
        assert uow.documents.append_revision(new, locked.revision, now) == 2
    assert _document_state(db_engine, doc.id) == (new.id, 2, now)
    with SqlUnitOfWork(db_engine) as uow:
        stored = uow.documents.get_document_revision(w.tenant, w.project, new.id)
        assert stored is not None and stored.revision == new
        old = uow.documents.get_document_revision(w.tenant, w.project, first.id)
        assert old is not None and old.revision == first


def test_duplicate_label_leaves_document_unchanged_and_transaction_usable(
    db_engine: Engine,
) -> None:
    w = World(db_engine)
    doc, first = _doc(w, _source(w).id)
    _store(w, doc, first)
    before = _document_state(db_engine, doc.id)
    with SqlUnitOfWork(db_engine) as uow:
        uow.documents.lock_document(w.tenant, w.project, doc.id)
        with pytest.raises(DocumentRevisionLabelTaken):
            uow.documents.append_revision(
                _next_revision(w, doc, _source(w).id, "A"), 1, T0 + timedelta(days=1)
            )
        assert uow.session.execute(text("SELECT 1")).scalar_one() == 1
        ok = _next_revision(w, doc, _source(w).id, "B")
        assert uow.documents.append_revision(ok, 1, T0 + timedelta(days=1)) == 2
    assert _document_state(db_engine, doc.id)[1] == 2
    assert before[1] == 1


def test_append_foreign_key_violations_are_not_label_errors(db_engine: Engine) -> None:
    w = World(db_engine)
    other = World(db_engine)
    doc, first = _doc(w, _source(w).id)
    _store(w, doc, first)
    cases = [
        ("fk_document_revisions_owner", _source(w).id, {"owner_id": other.user}),
        ("fk_document_revisions_creator", _source(w).id, {"created_by": other.user}),
        ("fk_document_revisions_source", _source(other).id, {}),
    ]
    for constraint, source_id, extra in cases:
        with (
            pytest.raises(IntegrityError, match=constraint),
            SqlUnitOfWork(db_engine) as uow,
        ):
            uow.documents.append_revision(
                _next_revision(w, doc, source_id, "B", **extra), 1, T0 + timedelta(days=1)
            )
    assert _document_state(db_engine, doc.id)[1] == 1


def test_external_url_must_be_https(db_engine: Engine) -> None:
    w = World(db_engine)
    doc, first = _doc(w, _source(w).id)
    _store(w, doc, first)
    with (
        pytest.raises(IntegrityError, match="ck_document_revisions_external_url"),
        SqlUnitOfWork(db_engine) as uow,
    ):
        uow.documents.append_revision(
            _next_revision(w, doc, _source(w).id, "B", external_url="http://x"), 1, T0
        )


def test_stale_expected_revision_is_an_assertion(db_engine: Engine) -> None:
    w = World(db_engine)
    doc, first = _doc(w, _source(w).id)
    _store(w, doc, first)
    with pytest.raises(AssertionError), SqlUnitOfWork(db_engine) as uow:
        uow.documents.append_revision(_next_revision(w, doc, _source(w).id, "B"), 7, T0)


def test_lock_document_hides_other_scopes(db_engine: Engine) -> None:
    w = World(db_engine)
    doc, first = _doc(w, _source(w).id)
    _store(w, doc, first)
    other_project = _project(db_engine, w.tenant, code="P-2")
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.documents.lock_document(w.tenant, other_project, doc.id) is None
        assert uow.documents.lock_document(_tenant(db_engine), w.project, doc.id) is None
        assert uow.documents.lock_document(w.tenant, w.project, uuid.uuid4()) is None


def test_second_lock_document_blocks_until_first_transaction_ends(db_engine: Engine) -> None:
    import time
    from concurrent.futures import ThreadPoolExecutor

    w = World(db_engine)
    doc, first = _doc(w, _source(w).id)
    _store(w, doc, first)
    holder = SqlUnitOfWork(db_engine)
    holder.__enter__()
    waiter_pid: list[int] = []

    def wait_for_lock() -> bool:
        with SqlUnitOfWork(db_engine) as uow:
            uow.session.execute(text("SET LOCAL lock_timeout = '20s'"))
            waiter_pid.append(uow.session.execute(text("SELECT pg_backend_pid()")).scalar_one())
            return uow.documents.lock_document(w.tenant, w.project, doc.id) is not None

    try:
        holder_pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
        assert holder.documents.lock_document(w.tenant, w.project, doc.id) is not None
        with ThreadPoolExecutor(max_workers=1) as pool:
            waiting = pool.submit(wait_for_lock)
            deadline = time.monotonic() + 10
            with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as poll:
                while True:
                    if waiter_pid:
                        blockers: Any = poll.execute(
                            text("SELECT pg_blocking_pids(:p)"), {"p": waiter_pid[0]}
                        ).scalar_one()
                        if holder_pid in blockers:
                            break
                    assert not waiting.done(), "second lock finished without blocking"
                    assert time.monotonic() < deadline, "second lock never blocked"
            assert not waiting.done()
            holder.__exit__(None, None, None)
            assert waiting.result(timeout=30) is True
    finally:
        if holder._session is not None:
            holder.__exit__(None, None, None)


def test_lock_asset_head_returns_highest_number_in_scope(db_engine: Engine) -> None:
    w = World(db_engine)
    intent = _intent(w.tenant, w.project, w.user)
    asset = _asset(intent, None)
    first = _revision(intent, asset.id, 1)
    second = _revision(intent, asset.id, 2)
    with SqlUnitOfWork(db_engine) as uow:
        uow.sources.insert_asset_with_revision(asset, first)
        params = {**vars(second), "page_manifest": None}
        uow.session.execute(_INSERT_SOURCE_REVISION, params)
    other_project = _project(db_engine, w.tenant, code="P-2")
    with SqlUnitOfWork(db_engine) as uow:
        head = uow.sources.lock_asset_head(w.tenant, w.project, asset.id)
        assert head == (asset, second)
        assert uow.sources.lock_asset_head(w.tenant, other_project, asset.id) is None
        assert uow.sources.lock_asset_head(_tenant(db_engine), w.project, asset.id) is None
        assert uow.sources.lock_asset_head(w.tenant, w.project, uuid.uuid4()) is None


def test_migration_0018_roundtrip_keeps_rows(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE documents_0018_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/documents_0018_roundtrip")
    columns = (
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_name = 'document_revisions' AND column_name IN "
        "('owner_id', 'effective_date', 'external_url', 'created_by')"
    )
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert len(conn.execute(text(columns)).all()) == 4
            command.downgrade(config, "0017")
            conn.commit()
            assert conn.execute(text(columns)).all() == []
            command.upgrade(config, "head")
            conn.commit()
            assert len(conn.execute(text(columns)).all()) == 4
    finally:
        engine.dispose()

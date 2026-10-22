"""Upload intents, source assets and source revisions on real PostgreSQL."""

from __future__ import annotations

import uuid
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.ports import SourceAssetRow, SourceRevisionRow, UploadIntentRow
from nanobim_backend.domain.sources import object_key_for
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_scopes_repo import _project, _tenant, _user

T0 = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)
SHA = "a" * 64


def _intent(
    tenant: uuid.UUID,
    project: uuid.UUID,
    user: uuid.UUID,
    expires_at: datetime = T0,
    sha256: str = SHA,
) -> UploadIntentRow:
    upload = uuid.uuid4()
    return UploadIntentRow(
        id=upload,
        tenant_id=tenant,
        project_id=project,
        created_by=user,
        purpose="SOURCE_DOCUMENT",
        file_name="plan.pdf",
        mime_type="application/pdf",
        size_bytes=10,
        sha256=sha256,
        object_key=object_key_for(tenant, project, upload),
        state="PENDING",
        expires_at=expires_at,
        created_at=T0,
        finalized_at=None,
    )


def _revision(intent: UploadIntentRow, asset: uuid.UUID, number: int = 1) -> SourceRevisionRow:
    return SourceRevisionRow(
        id=uuid.uuid4(),
        tenant_id=intent.tenant_id,
        project_id=intent.project_id,
        asset_id=asset,
        number=number,
        sha256=intent.sha256,
        size_bytes=intent.size_bytes,
        object_key=intent.object_key,
        state="QUARANTINED",
        reject_reason=None,
        detected_type=None,
        page_manifest=None,
        revision=1,
        created_at=T0,
        updated_at=T0,
    )


def _asset(intent: UploadIntentRow, upload_id: uuid.UUID | None) -> SourceAssetRow:
    return SourceAssetRow(
        id=uuid.uuid4(),
        tenant_id=intent.tenant_id,
        project_id=intent.project_id,
        kind="DOCUMENT",
        original_name=intent.file_name,
        created_by=intent.created_by,
        created_at=T0,
        upload_id=upload_id,
    )


class World:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine
        self.tenant = _tenant(engine)
        self.user = _user(engine, self.tenant)
        self.project = _project(engine, self.tenant)

    def intent(self, expires_at: datetime = T0, sha256: str = SHA) -> UploadIntentRow:
        return _intent(self.tenant, self.project, self.user, expires_at, sha256)


def test_cross_tenant_intent_rejected_by_constraint(db_engine: Engine) -> None:
    w = World(db_engine)
    other = _tenant(db_engine)
    other_user = _user(db_engine, other)
    with pytest.raises(IntegrityError, match="foreign key"), SqlUnitOfWork(db_engine) as uow:
        uow.sources.insert_intent(_intent(other, w.project, other_user))
    with pytest.raises(IntegrityError, match="foreign key"), SqlUnitOfWork(db_engine) as uow:
        uow.sources.insert_intent(_intent(w.tenant, w.project, other_user))


@pytest.mark.parametrize("sha", ["A" * 64, "a" * 63, "g" * 64])
def test_bad_sha256_rejected(db_engine: Engine, sha: str) -> None:
    w = World(db_engine)
    with (
        pytest.raises(IntegrityError, match="ck_upload_intents_sha256"),
        SqlUnitOfWork(db_engine) as uow,
    ):
        uow.sources.insert_intent(w.intent(sha256=sha))


def _stored(w: World) -> tuple[UploadIntentRow, SourceAssetRow, SourceRevisionRow]:
    intent = w.intent()
    asset = _asset(intent, intent.id)
    rev = _revision(intent, asset.id)
    with SqlUnitOfWork(w.engine) as uow:
        uow.sources.insert_intent(intent)
        uow.sources.insert_asset_with_revision(asset, rev)
    return intent, asset, rev


def test_revision_number_unique_per_asset(db_engine: Engine) -> None:
    w = World(db_engine)
    intent, asset, _ = _stored(w)
    with (
        pytest.raises(IntegrityError, match="uq_source_revisions_asset_number"),
        SqlUnitOfWork(db_engine) as uow,
    ):
        uow.sources.insert_asset_with_revision(_asset(intent, None), _revision(intent, asset.id))
    # same number on a different asset is fine; the failed asset above did not persist
    with SqlUnitOfWork(db_engine) as uow:
        other = _asset(intent, None)
        uow.sources.insert_asset_with_revision(other, _revision(intent, other.id))


def test_one_asset_per_upload(db_engine: Engine) -> None:
    w = World(db_engine)
    intent, _, _ = _stored(w)
    other = _asset(intent, intent.id)
    with (
        pytest.raises(IntegrityError, match="uq_source_assets_upload"),
        SqlUnitOfWork(db_engine) as uow,
    ):
        uow.sources.insert_asset_with_revision(other, _revision(intent, other.id))


def test_invalid_revision_state_and_sha_rejected(db_engine: Engine) -> None:
    w = World(db_engine)
    intent = w.intent()
    for field, value, name in (
        ("state", "DONE", "ck_source_revisions_state"),
        ("sha256", "ABC", "ck_source_revisions_sha256"),
    ):
        asset = _asset(intent, None)
        rev = _revision(intent, asset.id)
        rev = replace(rev, state=value) if field == "state" else replace(rev, sha256=value)
        with pytest.raises(IntegrityError, match=name), SqlUnitOfWork(db_engine) as uow:
            uow.sources.insert_intent(replace(intent, id=uuid.uuid4(), object_key="k" + name))
            uow.sources.insert_asset_with_revision(asset, rev)


def test_lock_intent_is_scoped(db_engine: Engine) -> None:
    w = World(db_engine)
    intent = w.intent()
    other_tenant = _tenant(db_engine)
    other_project = _project(db_engine, w.tenant, code="P-2")
    with SqlUnitOfWork(db_engine) as uow:
        uow.sources.insert_intent(intent)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.sources.lock_intent(w.tenant, w.project, intent.id) == intent
        assert uow.sources.lock_intent(other_tenant, w.project, intent.id) is None
        assert uow.sources.lock_intent(w.tenant, other_project, intent.id) is None
        assert uow.sources.lock_intent(w.tenant, w.project, uuid.uuid4()) is None


def test_mark_intent(db_engine: Engine) -> None:
    w = World(db_engine)
    intent = w.intent()
    with SqlUnitOfWork(db_engine) as uow:
        uow.sources.insert_intent(intent)
        uow.sources.mark_intent(intent.id, "FINALIZED", T0)
    with SqlUnitOfWork(db_engine) as uow:
        row = uow.sources.lock_intent(w.tenant, w.project, intent.id)
    assert row is not None and row.state == "FINALIZED" and row.finalized_at == T0


def test_set_source_state_is_fenced_by_revision(db_engine: Engine) -> None:
    w = World(db_engine)
    _, _, rev = _stored(w)
    manifest = {"pages": [{"index": 1}]}
    with SqlUnitOfWork(db_engine) as uow:
        assert not uow.sources.set_source_state(rev.id, 7, "READY", None, "pdf", manifest)
        stale = uow.sources.get_source_revision(w.tenant, w.project, rev.id)
        assert stale is not None and stale.state == "QUARANTINED" and stale.revision == 1
        assert uow.sources.set_source_state(rev.id, 1, "READY", None, "pdf", manifest)
        row = uow.sources.lock_source_revision(w.tenant, w.project, rev.id)
        assert row is not None
        assert (row.state, row.revision, row.detected_type) == ("READY", 2, "pdf")
        assert row.page_manifest == manifest
        assert not uow.sources.set_source_state(rev.id, 1, "REJECTED", "X", None, None)
        assert uow.sources.get_source_revision(uuid.uuid4(), w.project, rev.id) is None


def test_list_expired_pending_intents(db_engine: Engine) -> None:
    w = World(db_engine)
    due = [w.intent(expires_at=T0 - timedelta(minutes=m)) for m in (3, 2, 0)]
    future = w.intent(expires_at=T0 + timedelta(seconds=1))
    done, failed = w.intent(expires_at=T0), w.intent(expires_at=T0)
    with SqlUnitOfWork(db_engine) as uow:
        for i in [*due, future, done, failed]:
            uow.sources.insert_intent(i)
        uow.sources.mark_intent(done.id, "FINALIZED", T0)
        uow.sources.mark_intent(failed.id, "FAILED", None)
        listed = uow.sources.list_expired_pending_intents(T0, 10)
        assert [i.id for i in listed] == [i.id for i in due]
        assert [i.id for i in uow.sources.list_expired_pending_intents(T0, 2)] == [
            i.id for i in due[:2]
        ]


def test_object_key_has_no_file_name_and_differs_per_upload() -> None:
    t, p = uuid.uuid4(), uuid.uuid4()
    u1, u2 = uuid.uuid4(), uuid.uuid4()
    key = object_key_for(t, p, u1)
    assert key == f"t/{t}/p/{p}/u/{u1}"
    assert "plan" not in key and ".pdf" not in key
    assert key != object_key_for(t, p, u2)


def test_migration_roundtrip(pg_server: str) -> None:
    from tests.conftest import _execute_autocommit

    _execute_autocommit(pg_server, "CREATE DATABASE sources_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/sources_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            command.downgrade(config, "0015")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('upload_intents')")).scalar() is None
            assert conn.execute(text("SELECT to_regclass('settings_scopes')")).scalar() is not None
            command.upgrade(config, "head")
            conn.commit()
    finally:
        engine.dispose()

"""Upload sweeper on real PostgreSQL with the in-memory object store."""

from __future__ import annotations

import hashlib
import threading
from dataclasses import replace
from datetime import timedelta
from functools import partial
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from sqlalchemy import Engine

from nanobim_backend.app.ports import AuthorizationCheck, UnitOfWork, UploadIntentRow
from nanobim_backend.app.upload_sweeper import sweep_expired_uploads
from nanobim_backend.infra.config import ConfigError, Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.runner import JobRunner
from tests.test_sources_repo import T0, World

GRACE = timedelta(minutes=15)
DATA = b"x"


def _put(store: InMemoryObjectStore, intent: UploadIntentRow) -> None:
    store.put(intent.object_key, DATA, hashlib.sha256(DATA).hexdigest())


def _state(engine: Engine, intent: UploadIntentRow) -> str:
    with SqlUnitOfWork(engine) as uow:
        row = uow.sources.lock_intent(intent.tenant_id, intent.project_id, intent.id)
        assert row is not None
        return row.state


def _insert(engine: Engine, *intents: UploadIntentRow) -> None:
    with SqlUnitOfWork(engine) as uow:
        for i in intents:
            uow.sources.insert_intent(i)


def test_sweeps_only_expired_beyond_grace_and_keeps_finalized(db_engine: Engine) -> None:
    w = World(db_engine)
    store = InMemoryObjectStore()
    old = w.intent(expires_at=T0 - GRACE - timedelta(seconds=1))
    within = w.intent(expires_at=T0 - GRACE + timedelta(seconds=1))
    final = w.intent(expires_at=T0 - timedelta(days=1))
    _insert(db_engine, old, within, final)
    with SqlUnitOfWork(db_engine) as uow:
        uow.sources.mark_intent(final.id, "FINALIZED", T0)
    for i in (old, within, final):
        _put(store, i)
    assert sweep_expired_uploads(partial(SqlUnitOfWork, db_engine), store, T0, GRACE, 10) == 1
    assert _state(db_engine, old) == "FAILED"
    assert _state(db_engine, within) == "PENDING"
    assert _state(db_engine, final) == "FINALIZED"
    keys = {o.key for o in store.list("")}
    assert keys == {within.object_key, final.object_key}


def test_expired_intent_without_object_fails_quietly(db_engine: Engine) -> None:
    w = World(db_engine)
    intent = w.intent(expires_at=T0 - timedelta(hours=1))
    _insert(db_engine, intent)
    store = InMemoryObjectStore()
    assert sweep_expired_uploads(partial(SqlUnitOfWork, db_engine), store, T0, GRACE, 10) == 1
    assert _state(db_engine, intent) == "FAILED"


def test_delete_failure_rolls_back_batch_and_retry_completes(db_engine: Engine) -> None:
    w = World(db_engine)
    intents = [w.intent(expires_at=T0 - timedelta(hours=h)) for h in (3, 2, 1)]
    _insert(db_engine, *intents)
    store = InMemoryObjectStore()
    for i in intents:
        _put(store, i)
    broken = Mock(wraps=store)
    broken.delete.side_effect = [None, OSError("boom")]
    factory = partial(SqlUnitOfWork, db_engine)
    with pytest.raises(OSError):
        sweep_expired_uploads(factory, broken, T0, GRACE, 10)
    assert {_state(db_engine, i) for i in intents} == {"PENDING"}
    assert sweep_expired_uploads(factory, store, T0, GRACE, 10) == 3
    assert {_state(db_engine, i) for i in intents} == {"FAILED"}
    assert list(store.list("")) == []


def test_limit_bounds_each_call(db_engine: Engine) -> None:
    w = World(db_engine)
    intents = [w.intent(expires_at=T0 - timedelta(hours=h)) for h in range(1, 6)]
    _insert(db_engine, *intents)
    store = InMemoryObjectStore()
    factory = partial(SqlUnitOfWork, db_engine)
    assert sweep_expired_uploads(factory, store, T0, GRACE, 2) == 2
    assert sweep_expired_uploads(factory, store, T0, GRACE, 2) == 2
    assert sweep_expired_uploads(factory, store, T0, GRACE, 2) == 1
    assert sweep_expired_uploads(factory, store, T0, GRACE, 2) == 0


def test_concurrent_sweeps_never_process_an_intent_twice(db_engine: Engine) -> None:
    w = World(db_engine)
    intents = [w.intent(expires_at=T0 - timedelta(hours=h)) for h in range(1, 5)]
    _insert(db_engine, *intents)
    inside = threading.Event()
    release = threading.Event()
    deleted: list[str] = []
    lock = threading.Lock()

    class Store(InMemoryObjectStore):
        def __init__(self, *, block: bool) -> None:
            super().__init__()
            self._block = block

        def delete(self, key: str) -> None:
            with lock:
                deleted.append(key)
            if self._block:
                inside.set()
                assert release.wait(10)

    factory = partial(SqlUnitOfWork, db_engine)
    results: list[int] = []
    first = threading.Thread(
        target=lambda: results.append(
            sweep_expired_uploads(factory, Store(block=True), T0, GRACE, 2)
        )
    )
    first.start()
    assert inside.wait(10)
    # first holds two locked rows mid-transaction; the second must take the other two
    other = sweep_expired_uploads(factory, Store(block=False), T0, GRACE, 4)
    release.set()
    first.join(10)
    assert not first.is_alive()
    assert results == [2] and other == 2
    assert sorted(deleted) == sorted(i.object_key for i in intents)
    assert {_state(db_engine, i) for i in intents} == {"FAILED"}


def test_runner_sweeps_uploads_once_per_interval(settings: Settings) -> None:
    settings = replace(settings, upload_sweep_interval_seconds=300.0, upload_sweep_limit=7)
    uow = Mock(spec=UnitOfWork)
    store = InMemoryObjectStore()
    runner = JobRunner(lambda: uow, settings, Mock(spec=AuthorizationCheck), object_store=store)
    clock = Mock(return_value=100.0)
    with (
        patch("nanobim_backend.worker.runner.time", SimpleNamespace(monotonic=clock)),
        patch(
            "nanobim_backend.worker.runner.upload_sweeper.sweep_expired_uploads", return_value=3
        ) as sweep,
    ):
        assert runner.sweep_uploads_if_due() == 3
        args = sweep.call_args.args
        assert args[1] is store and args[3] == timedelta(seconds=900) and args[4] == 7
        clock.return_value = 399.9
        assert runner.sweep_uploads_if_due() is None
        assert sweep.call_count == 1
        clock.return_value = 400.0
        assert runner.sweep_uploads_if_due() == 3
        assert sweep.call_count == 2


def test_runner_upload_sweep_failure_is_logged_by_class_only(
    settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    runner = JobRunner(
        lambda: Mock(spec=UnitOfWork),
        settings,
        Mock(spec=AuthorizationCheck),
        object_store=InMemoryObjectStore(),
    )
    with patch(
        "nanobim_backend.worker.runner.upload_sweeper.sweep_expired_uploads",
        side_effect=OSError("t/SECRET-KEY"),
    ):
        assert runner.sweep_uploads_if_due() is None
    assert "OSError" in caplog.text and "SECRET-KEY" not in caplog.text


def test_upload_sweep_settings_defaults_and_validation(env: dict[str, str]) -> None:
    s = Settings.from_env(env)
    assert (s.upload_sweep_interval_seconds, s.upload_sweep_grace_seconds) == (300.0, 900.0)
    for name in ("UPLOAD_SWEEP_INTERVAL_SECONDS", "UPLOAD_SWEEP_GRACE_SECONDS"):
        for bad in ("0", "-1"):
            with pytest.raises(ConfigError):
                Settings.from_env({**env, f"NANOBIM_{name}": bad})

import uuid
from typing import Any

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.events import InvalidEvent, append_event, to_envelope
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork


def _args(**over: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "tenant_id": uuid.uuid4(),
        "project_id": uuid.uuid4(),
        "type": "job.completed",
        "aggregate_id": uuid.uuid4(),
        "aggregate_revision": 1,
        "correlation_id": uuid.uuid4(),
        "causation_id": None,
        "payload": {"jobId": str(uuid.uuid4()), "status": "SUCCEEDED"},
    }
    base.update(over)
    return base


def _count(engine: Engine) -> int:
    with engine.connect() as conn:
        return int(conn.execute(text("SELECT count(*) FROM events")).scalar_one())


def test_rollback_leaves_no_row(db_engine: Engine) -> None:
    before = _count(db_engine)
    uow = SqlUnitOfWork(db_engine)
    with uow:
        append_event(uow, **_args())
        uow.rollback()
    assert _count(db_engine) == before


def test_commit_stores_row_with_valid_envelope(db_engine: Engine) -> None:
    args = _args(causation_id=uuid.uuid4())
    uow = SqlUnitOfWork(db_engine)
    with uow:
        event_id = append_event(uow, **args)
    with uow:
        (row,) = uow.events.read_after(args["tenant_id"], args["project_id"], 0, 10)
    envelope = to_envelope(row)
    assert envelope["eventId"] == str(event_id)
    assert "seq" not in envelope
    assert get_registry().validate("event-envelope", envelope) == []


@pytest.mark.parametrize(
    "over",
    [
        {"type": "nope.created"},
        {"payload": {"title": "secret"}},
        {"aggregate_revision": 0},
        {"correlation_id": "not-a-uuid"},
    ],
)
def test_invalid_envelope_raises_before_insert(db_engine: Engine, over: dict[str, Any]) -> None:
    before = _count(db_engine)
    uow = SqlUnitOfWork(db_engine)
    with pytest.raises(InvalidEvent), uow:
        append_event(uow, **_args(**over))
    assert _count(db_engine) == before


def test_duplicate_aggregate_type_revision_fails(db_engine: Engine) -> None:
    args = _args()
    uow = SqlUnitOfWork(db_engine)
    with pytest.raises(IntegrityError), uow:
        append_event(uow, **args)
        append_event(uow, **args)
    with uow:
        assert uow.events.read_after(args["tenant_id"], args["project_id"], 0, 10) == []


def test_read_after_scope_order_limit_and_seq_of(db_engine: Engine) -> None:
    tenant, project = uuid.uuid4(), uuid.uuid4()
    other = _args()
    uow = SqlUnitOfWork(db_engine)
    ids = []
    with uow:
        for rev in (1, 2, 3):
            ids.append(
                append_event(
                    uow, **_args(tenant_id=tenant, project_id=project, aggregate_revision=rev)
                )
            )
        other_id = append_event(uow, **other)
    with uow:
        events = uow.events
        rows = events.read_after(tenant, project, 0, 10)
        assert [r.event_id for r in rows] == ids
        assert [r.event_id for r in events.read_after(tenant, project, 0, 2)] == ids[:2]
        assert [r.event_id for r in events.read_after(tenant, project, rows[0].seq, 10)] == ids[1:]
        assert events.read_after(uuid.uuid4(), project, 0, 10) == []
        assert events.seq_of(tenant, project, ids[0]) == rows[0].seq
        assert events.seq_of(tenant, project, other_id) is None
        assert events.oldest_seq(tenant, project) == rows[0].seq
        assert events.oldest_seq(uuid.uuid4(), uuid.uuid4()) is None


def test_appends_serialize_per_project_in_commit_order(db_engine: Engine) -> None:
    tenant, project_p, project_q = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    a, b = SqlUnitOfWork(db_engine), SqlUnitOfWork(db_engine)
    with a:
        id_a = append_event(a, **_args(tenant_id=tenant, project_id=project_p))
        with pytest.raises(DBAPIError, match=r"lock timeout"), b:
            b.session.execute(text("SET LOCAL lock_timeout = '200ms'"))
            append_event(b, **_args(tenant_id=tenant, project_id=project_p))
        with b:
            b.session.execute(text("SET LOCAL lock_timeout = '200ms'"))
            append_event(b, **_args(tenant_id=tenant, project_id=project_q))
    with b:
        id_b = append_event(b, **_args(tenant_id=tenant, project_id=project_p))
    with a:
        rows = a.events.read_after(tenant, project_p, 0, 10)
    assert [r.event_id for r in rows] == [id_a, id_b]


def test_envelope_validated_with_configured_contracts_dir(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Any
) -> None:
    import shutil

    from nanobim_backend.app.contracts import default_contracts_dir

    alt = tmp_path / "elsewhere"
    shutil.copytree(default_contracts_dir(), alt)
    monkeypatch.setenv("NANOBIM_CONTRACTS_DIR", str(alt))
    seen: list[Any] = []
    from nanobim_backend.app import events

    real = get_registry

    def spy(*a: Any, **k: Any) -> Any:
        reg = real(*a, **k)
        seen.append(reg)
        return reg

    monkeypatch.setattr("nanobim_backend.app.events.get_registry", spy)

    class _Events:
        def append(self, record: Any) -> None:
            pass

    class _Uow:
        events = _Events()

    events.append_event(_Uow(), **_args())  # type: ignore[arg-type]
    assert seen[0] is get_registry(alt)

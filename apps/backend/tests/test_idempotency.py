import threading
import time
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

import pytest
from fastapi import Depends
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text
from sqlalchemy.orm import Session

from nanobim_backend.api.contracts import default_contracts_dir, get_registry
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.api.main import create_app
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import (
    IdempotencyScope,
    StoredResponse,
    purge_expired,
    run_idempotent,
)
from nanobim_backend.infra.config import Settings

SCOPE = IdempotencyScope("t1", "actor-1", "createJob", {"projectId": "p1"})
BODY = {"a": 1, "b": {"x": [1, 2], "y": "é"}}


class Counter:
    def __init__(self) -> None:
        self.calls = 0

    def __call__(self) -> StoredResponse:
        self.calls += 1
        return StoredResponse(201, {"id": self.calls}, {"ETag": '"v1"', "X-Other": "no"})


def run(
    engine: Engine, execute: Counter, key: uuid.UUID, scope: IdempotencyScope = SCOPE, **kw: Any
) -> StoredResponse:
    body = kw.pop("body", BODY)
    with Session(engine) as session:
        return run_idempotent(session, scope, key, body, execute, **kw)


def test_same_key_same_body_executes_once(db_engine: Engine) -> None:
    key, counter = uuid.uuid4(), Counter()
    first = run(db_engine, counter, key)
    second = run(db_engine, counter, key, body={"b": {"y": "é", "x": [1, 2]}, "a": 1})
    assert counter.calls == 1
    assert first == second == StoredResponse(201, {"id": 1}, {"ETag": '"v1"'})


def test_different_body_conflicts_without_executing(db_engine: Engine) -> None:
    key, counter = uuid.uuid4(), Counter()
    run(db_engine, counter, key)
    with pytest.raises(AppError) as info:
        run(db_engine, counter, key, body={**BODY, "a": 2})
    assert (info.value.status, info.value.code, info.value.retryable) == (
        409,
        "IDEMPOTENCY_CONFLICT",
        False,
    )
    assert counter.calls == 1


def test_different_path_params_conflict(db_engine: Engine) -> None:
    key, counter = uuid.uuid4(), Counter()
    run(db_engine, counter, key)
    other = IdempotencyScope("t1", "actor-1", "createJob", {"projectId": "p2"})
    with pytest.raises(AppError):
        run(db_engine, counter, key, other)


def test_execute_failure_leaves_no_record(db_engine: Engine) -> None:
    key, counter = uuid.uuid4(), Counter()

    def boom() -> StoredResponse:
        raise RuntimeError("x")

    with pytest.raises(RuntimeError), Session(db_engine) as session:
        run_idempotent(session, SCOPE, key, BODY, boom)
    with db_engine.connect() as conn:
        count: int = conn.execute(
            text("SELECT count(*) FROM idempotency_records WHERE idem_key = :k"), {"k": key}
        ).scalar_one()
    assert count == 0
    run(db_engine, counter, key)
    assert counter.calls == 1


def test_non_2xx_result_is_not_stored(db_engine: Engine) -> None:
    key, calls = uuid.uuid4(), []

    def fail() -> StoredResponse:
        calls.append(1)
        return StoredResponse(422, {"code": "X"})

    with Session(db_engine) as session:
        assert run_idempotent(session, SCOPE, key, BODY, fail).status_code == 422
    with Session(db_engine) as session:
        run_idempotent(session, SCOPE, key, BODY, fail)
    assert len(calls) == 2


@pytest.fixture(scope="module")
def side_effects(db_engine: Engine) -> Engine:
    with db_engine.begin() as conn:
        conn.execute(text("CREATE TABLE idem_side_effects (idem_key uuid NOT NULL)"))
    return db_engine


def _writes(engine: Engine, key: uuid.UUID) -> tuple[int, int]:
    with engine.connect() as conn:
        effects: int = conn.execute(
            text("SELECT count(*) FROM idem_side_effects WHERE idem_key = :k"), {"k": key}
        ).scalar_one()
        records: int = conn.execute(
            text("SELECT count(*) FROM idempotency_records WHERE idem_key = :k"), {"k": key}
        ).scalar_one()
    return effects, records


@pytest.mark.parametrize(("status", "expected"), [(201, (1, 1)), (422, (0, 0)), (503, (0, 0))])
def test_execute_writes_commit_only_with_a_stored_2xx(
    side_effects: Engine, status: int, expected: tuple[int, int]
) -> None:
    key = uuid.uuid4()
    with Session(side_effects) as session:

        def write() -> StoredResponse:
            session.execute(text("INSERT INTO idem_side_effects VALUES (:k)"), {"k": key})
            return StoredResponse(status, {})

        assert run_idempotent(session, SCOPE, key, BODY, write).status_code == status
    assert _writes(side_effects, key) == expected


def test_execute_writes_roll_back_when_execute_raises(side_effects: Engine) -> None:
    key = uuid.uuid4()
    with Session(side_effects) as session:

        def write_then_fail() -> StoredResponse:
            session.execute(text("INSERT INTO idem_side_effects VALUES (:k)"), {"k": key})
            raise RuntimeError("x")

        with pytest.raises(RuntimeError):
            run_idempotent(session, SCOPE, key, BODY, write_then_fail)
    assert _writes(side_effects, key) == (0, 0)


def test_other_actor_or_operation_is_independent(db_engine: Engine) -> None:
    key, counter = uuid.uuid4(), Counter()
    run(db_engine, counter, key)
    run(db_engine, counter, key, IdempotencyScope("t1", "actor-2", "createJob", SCOPE.path_params))
    run(db_engine, counter, key, IdempotencyScope("t1", "actor-1", "cancelJob", SCOPE.path_params))
    run(db_engine, counter, key, IdempotencyScope("t2", "actor-1", "createJob", SCOPE.path_params))
    assert counter.calls == 4


def test_concurrent_duplicates_execute_once(db_engine: Engine) -> None:
    key = uuid.uuid4()
    barrier = threading.Barrier(2)
    calls: list[int] = []
    results: list[StoredResponse] = []

    def execute() -> StoredResponse:
        calls.append(1)
        time.sleep(0.5)
        return StoredResponse(201, {"id": 1}, {"Location": "/jobs/1"})

    def worker() -> None:
        barrier.wait()
        with Session(db_engine) as session:
            results.append(run_idempotent(session, SCOPE, key, BODY, execute))

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=20)
    assert len(calls) == 1
    assert len(results) == 2
    assert results[0] == results[1]


def test_lock_timeout_returns_in_progress(db_engine: Engine) -> None:
    key = uuid.uuid4()
    started, release = threading.Event(), threading.Event()

    def slow() -> StoredResponse:
        started.set()
        release.wait(10)
        return StoredResponse(201, {})

    def first() -> None:
        with Session(db_engine) as session:
            run_idempotent(session, SCOPE, key, BODY, slow)

    thread = threading.Thread(target=first)
    thread.start()
    try:
        assert started.wait(10)
        with pytest.raises(AppError) as info:
            run(db_engine, Counter(), key, lock_timeout_seconds=0.2)
        assert (info.value.status, info.value.code, info.value.retryable) == (
            409,
            "IDEMPOTENCY_IN_PROGRESS",
            True,
        )
    finally:
        release.set()
        thread.join(timeout=20)


def test_expired_key_is_accepted_as_new_before_purge(db_engine: Engine) -> None:
    key, counter = uuid.uuid4(), Counter()
    run(db_engine, counter, key, now=datetime.now(UTC) - timedelta(days=8))
    second = run(db_engine, counter, key, body={"changed": True})
    assert counter.calls == 2
    assert second.body == {"id": 2}


def test_purge_removes_only_expired(db_engine: Engine) -> None:
    old, fresh, counter = uuid.uuid4(), uuid.uuid4(), Counter()
    now = datetime.now(UTC)
    run(db_engine, counter, old, now=now - timedelta(days=8))
    run(db_engine, counter, fresh, now=now)
    with Session(db_engine) as session:
        purge_expired(session, now)
    with db_engine.connect() as conn:
        keys = {r[0] for r in conn.execute(text("SELECT idem_key FROM idempotency_records"))}
    assert old not in keys
    assert fresh in keys
    run(db_engine, counter, old)
    assert counter.calls == 3


def test_purge_keeps_unexpired(db_engine: Engine) -> None:
    key, counter = uuid.uuid4(), Counter()
    now = datetime.now(UTC)
    run(db_engine, counter, key, now=now)
    with Session(db_engine) as session:
        purge_expired(session, now + timedelta(days=1))
    run(db_engine, counter, key)
    assert counter.calls == 1


@pytest.fixture
def client(settings: Settings) -> TestClient:
    app = create_app(settings)

    @app.post("/probe")
    def probe(key: Annotated[uuid.UUID, Depends(idempotency_key)]) -> dict[str, str]:
        return {"key": str(key)}

    return TestClient(app)


def test_header_accepts_uuid(client: TestClient) -> None:
    key = str(uuid.uuid4())
    assert client.post("/probe", headers={"Idempotency-Key": key}).json() == {"key": key}
    upper = client.post("/probe", headers={"Idempotency-Key": key.upper()})
    assert upper.json() == {"key": key}


NON_CANONICAL = "5f1f3a52-3c9e-4f0b-9d55-6f1b2c3d4e5f"


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"Idempotency-Key": "not-a-uuid"},
        {"Idempotency-Key": ""},
        {"Idempotency-Key": "{" + NON_CANONICAL + "}"},
        {"Idempotency-Key": "urn:uuid:" + NON_CANONICAL},
        {"Idempotency-Key": NON_CANONICAL.replace("-", "")},
    ],
)
def test_missing_or_malformed_header_is_validation_error(
    client: TestClient, headers: dict[str, str]
) -> None:
    response = client.post("/probe", headers=headers)
    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "VALIDATION_FAILED"
    assert body["fieldErrors"][0]["path"] == "/header/Idempotency-Key"
    registry = get_registry(default_contracts_dir())
    assert registry.validate("error", body) == []

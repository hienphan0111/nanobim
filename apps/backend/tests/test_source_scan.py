"""source.scan: the pure ``classify`` table and the handler on real PostgreSQL."""

from __future__ import annotations

import hashlib
import logging
import uuid
from typing import Any, BinaryIO

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.source_scan import PdfFailure, PdfManifest, classify
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.handlers import HandlerDeps, build_handler_registry
from nanobim_backend.worker.handlers.source_scan import make_source_scan_handler
from nanobim_backend.worker.runner import JobRunner
from tests.pdf_fixtures import pdf_bytes, three_pages
from tests.test_authorization import ISSUER, NOW, Keys, token
from tests.test_uploads_create import body, setup
from tests.test_uploads_finalize import BoundedUnitOfWork, finalize

LIMIT = 1000
PDF_ARGS = ("DESIGN_DOCUMENT", "a.pdf", "application/pdf")
# A complete synthetic 1x1 grayscale PNG, including IHDR, IDAT and IEND chunks.
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d49484452000000010000000108000000003a7e9b55"
    "0000000a49444154789c636000000002000148afa4710000000049454e44ae426082"
)


@pytest.mark.parametrize(
    ("args", "size", "prefix", "state", "reason"),
    [
        (PDF_ARGS, 10, b"%PDF-1.7 x", "READY", None),
        (("PROJECT_REFERENCE", "a.PNG", "image/png"), 10, b"\x89PNG\r\n\x1a\n..", "READY", None),
        (("PROJECT_REFERENCE", "a.jpg", "image/jpeg"), 10, b"\xff\xd8\xff\xe0", "READY", None),
        (PDF_ARGS, 10, b"MZ\x90\x00", "REJECTED", "CONTENT_TYPE_MISMATCH"),
        (PDF_ARGS, 10, b"", "REJECTED", "CONTENT_TYPE_MISMATCH"),
        ((*PDF_ARGS[:2], "image/png"), 10, b"%PDF-1.7", "REJECTED", "CONTENT_TYPE_MISMATCH"),
        (
            ("DESIGN_DOCUMENT", "a.png", "image/png"),
            10,
            b"\x89PNG\r\n\x1a\n",
            "REJECTED",
            "TYPE_NOT_ALLOWED",
        ),
        (
            ("DESIGN_DOCUMENT", "a.exe", "application/pdf"),
            10,
            b"%PDF-",
            "REJECTED",
            "TYPE_NOT_ALLOWED",
        ),
        (("CAD", "a.pdf", "application/pdf"), 10, b"%PDF-", "REJECTED", "TYPE_NOT_ALLOWED"),
        (PDF_ARGS, LIMIT, b"%PDF-1.7", "READY", None),
        (PDF_ARGS, LIMIT + 1, b"%PDF-1.7", "REJECTED", "SIZE_LIMIT_EXCEEDED"),
    ],
)
def test_classify(
    args: tuple[str, str, str], size: int, prefix: bytes, state: str, reason: str | None
) -> None:
    verdict = classify(*args, size, prefix, LIMIT)
    assert (verdict.state, verdict.reason_code) == (state, reason)


class SpyStore(InMemoryObjectStore):
    """Records the public calls made on it; the store's own internal calls are not counted."""

    def __init__(self) -> None:
        super().__init__(clock=lambda: NOW)
        self.calls: list[str] = []
        self._depth = 0

    def _spied(self, name: str, call: Any) -> Any:
        if self._depth == 0:
            self.calls.append(name)
        self._depth += 1
        try:
            return call()
        finally:
            self._depth -= 1

    def get(self, key: str) -> bytes:
        data: bytes = self._spied("get", lambda: super(SpyStore, self).get(key))
        return data

    def read_into(self, *args: Any, **kwargs: Any) -> int:
        n: int = self._spied("read_into", lambda: super(SpyStore, self).read_into(*args, **kwargs))
        return n

    def read_prefix(self, key: str, length: int) -> bytes:
        data: bytes = self._spied(
            "read_prefix", lambda: super(SpyStore, self).read_prefix(key, length)
        )
        return data

    def head(self, key: str) -> Any:
        return self._spied("head", lambda: super(SpyStore, self).head(key))


@pytest.fixture
def store() -> SpyStore:
    return SpyStore()


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine, store: SpyStore) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(
        settings,
        signing_keys=Keys(),
        uow_factory=lambda: BoundedUnitOfWork(db_engine),
        object_store=store,
    )
    app.state.clock = lambda: NOW
    return TestClient(app)


class Allow:
    def still_allowed(self, *args: object) -> bool:
        return True


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def upload(
    client: TestClient,
    db_engine: Engine,
    data: bytes | None = None,
    file_name: str = "Secret plan.pdf",
    **extra: str,
) -> tuple[uuid.UUID, uuid.UUID]:
    """A finalized upload of ``data`` (default: a valid PDF); returns (project id, revision id)."""
    data = pdf_bytes(three_pages()) if data is None else data
    _, pid, _, sub = setup(db_engine)
    digest = hashlib.sha256(data).hexdigest()
    payload = body(fileName=file_name, sizeBytes=len(data), sha256=digest, **extra)
    headers = {**token(sub), "Idempotency-Key": str(uuid.uuid4())}
    resp = client.post(f"/v2/projects/{pid}/uploads", json=payload, headers=headers)
    assert resp.status_code == 201, resp.text
    grant = resp.json()
    assert isinstance(client.app, FastAPI)
    client.app.state.object_store.simulate_presigned_put(
        grant["uploadUrl"], data, grant["requiredHeaders"]
    )
    done = finalize(
        client,
        pid,
        sub,
        uuid.UUID(grant["uploadId"]),
        {"sha256": digest, "sizeBytes": len(data)},
    )
    assert done.status_code == 202, done.text
    return pid, uuid.UUID(done.json()["sourceRevisionId"])


def runner(db_engine: Engine, settings: Settings, store: SpyStore) -> tuple[JobRunner, Any]:
    store.calls.clear()  # only what the handler does from here on
    uow_factory = lambda: SqlUnitOfWork(db_engine)  # noqa: E731
    registry = build_handler_registry(HandlerDeps(settings, store, uow_factory))
    return JobRunner(uow_factory, settings, Allow()), registry


def row(engine: Engine, sql: str, **params: Any) -> list[Any]:
    with engine.begin() as conn:
        return list(conn.execute(text(sql), params).all())


def revision(engine: Engine, rid: uuid.UUID) -> Any:
    return row(
        engine,
        "SELECT state, reject_reason, detected_type, revision FROM source_revisions WHERE id = :i",
        i=rid,
    )[0]


def events(engine: Engine, pid: uuid.UUID) -> list[Any]:
    return row(
        engine, "SELECT * FROM events WHERE project_id = :p AND type = 'source.ready'", p=pid
    )


def audits(engine: Engine, rid: uuid.UUID) -> list[Any]:
    return row(
        engine,
        "SELECT action, actor_id, reason FROM audit_records "
        "WHERE entity_id = :i AND action LIKE 'source.%'",
        i=rid,
    )


def test_valid_pdf_ends_ready_with_one_event_and_one_audit(
    client: TestClient, db_engine: Engine, settings: Settings, store: SpyStore
) -> None:
    pid, rid = upload(client, db_engine)
    run, registry = runner(db_engine, settings, store)
    assert run.run_once(registry)
    state, reason, detected, rev = revision(db_engine, rid)
    assert (state, reason, detected) == ("READY", None, "application/pdf")
    [event] = events(db_engine, pid)
    assert event.aggregate_id == rid and event.aggregate_revision == rev
    assert event.payload == {"sourceRevisionId": str(rid), "status": "READY"}
    envelope = {
        "eventId": str(event.event_id),
        "type": event.type,
        "schemaVersion": event.schema_version,
        "aggregateId": str(event.aggregate_id),
        "aggregateRevision": event.aggregate_revision,
        "projectId": str(event.project_id),
        "occurredAt": event.occurred_at.isoformat().replace("+00:00", "Z"),
        "correlationId": str(event.correlation_id),
        "causationId": None if event.causation_id is None else str(event.causation_id),
        "payload": event.payload,
    }
    assert get_registry().validate("event-envelope", envelope) == []
    [audit] = audits(db_engine, rid)
    assert audit.action == "source.ready"
    assert row(db_engine, "SELECT state FROM jobs WHERE project_id = :p", p=pid)[0].state == (
        "SUCCEEDED"
    )
    assert set(store.calls) == {"read_prefix", "head", "read_into"}


def test_invalid_file_ends_rejected_object_deleted_no_event(
    client: TestClient, db_engine: Engine, settings: Settings, store: SpyStore
) -> None:
    pid, rid = upload(client, db_engine, b"MZ\x90\x00 not a pdf")
    key = row(db_engine, "SELECT object_key FROM source_revisions WHERE id = :i", i=rid)[0][0]
    run, registry = runner(db_engine, settings, store)
    assert run.run_once(registry)
    state, reason, _, _ = revision(db_engine, rid)
    assert (state, reason) == ("REJECTED", "CONTENT_TYPE_MISMATCH")
    assert events(db_engine, pid) == []
    [audit] = audits(db_engine, rid)
    assert (audit.action, audit.reason) == ("source.rejected", "CONTENT_TYPE_MISMATCH")
    assert list(store.list(key)) == []
    assert "get" not in store.calls and "read_into" not in store.calls


def test_second_run_is_a_noop(
    client: TestClient, db_engine: Engine, settings: Settings, store: SpyStore
) -> None:
    pid, rid = upload(client, db_engine)
    run, registry = runner(db_engine, settings, store)
    assert run.run_once(registry)
    # Simulate a retry after the commit: the same job runs again.
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE jobs SET state = 'QUEUED', attempt = 0 WHERE project_id = :p"), {"p": pid}
        )
    assert run.run_once(registry)
    assert len(events(db_engine, pid)) == 1 and len(audits(db_engine, rid)) == 1
    assert revision(db_engine, rid).state == "READY"


def test_lost_lease_commits_nothing(
    client: TestClient, db_engine: Engine, settings: Settings, store: SpyStore
) -> None:
    pid, rid = upload(client, db_engine)
    run, registry = runner(db_engine, settings, store)
    real_head = store.head

    def steal(key: str) -> Any:
        with db_engine.begin() as conn:
            conn.execute(
                text("UPDATE jobs SET fencing_token = fencing_token + 1 WHERE project_id = :p"),
                {"p": pid},
            )
        return real_head(key)

    store.head = steal  # type: ignore[method-assign]
    assert run.run_once(registry)
    assert revision(db_engine, rid).state in ("PROCESSING", "QUARANTINED")
    assert events(db_engine, pid) == [] and audits(db_engine, rid) == []


def test_logs_audit_and_event_carry_no_file_details(
    client: TestClient,
    db_engine: Engine,
    settings: Settings,
    store: SpyStore,
    caplog: pytest.LogCaptureFixture,
) -> None:
    pid, rid = upload(client, db_engine)
    key = row(db_engine, "SELECT object_key FROM source_revisions WHERE id = :i", i=rid)[0][0]
    run, registry = runner(db_engine, settings, store)
    with caplog.at_level(logging.DEBUG):
        run.run_once(registry)
    blob = caplog.text + repr(audits(db_engine, rid)) + repr(events(db_engine, pid))
    for secret in ("Secret plan", key, "http", "%PDF"):
        assert secret not in blob


def test_failed_delete_is_logged_by_class_name_only(
    client: TestClient,
    db_engine: Engine,
    settings: Settings,
    store: SpyStore,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _, rid = upload(client, db_engine, b"MZ\x90\x00")

    def boom(key: str) -> None:
        raise RuntimeError(f"secret {key}")

    store.delete = boom  # type: ignore[method-assign]
    run, registry = runner(db_engine, settings, store)
    with caplog.at_level(logging.WARNING):
        run.run_once(registry)
    assert revision(db_engine, rid).state == "REJECTED"
    assert "RuntimeError" in caplog.text and "secret" not in caplog.text


def test_retry_after_rejected_commit_deletes_the_object(
    client: TestClient, db_engine: Engine, settings: Settings, store: SpyStore
) -> None:
    pid, rid = upload(client, db_engine, b"MZ\x90\x00")
    key = row(db_engine, "SELECT object_key FROM source_revisions WHERE id = :i", i=rid)[0][0]
    store.delete = lambda key: None  # type: ignore[method-assign]  # the delete never happened
    run, registry = runner(db_engine, settings, store)
    assert run.run_once(registry)
    assert list(store.list(key)) != []
    del store.delete
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE jobs SET state = 'QUEUED', attempt = 0 WHERE project_id = :p"), {"p": pid}
        )
    assert run.run_once(registry)
    assert list(store.list(key)) == []
    assert len(audits(db_engine, rid)) == 1


class SpyInspector:
    def __init__(self) -> None:
        self.calls = 0

    def inspect(self, fileobj: BinaryIO, max_pages: int) -> PdfManifest | PdfFailure:
        self.calls += 1
        return PdfManifest(())


@pytest.mark.parametrize(
    ("data", "file_name", "extra", "calls"),
    [
        (None, "a.pdf", {}, 1),
        (
            b"\x89PNG\r\n\x1a\n image",
            "a.png",
            {"mimeType": "image/png", "purpose": "PROJECT_REFERENCE"},
            0,
        ),
    ],
)
def test_pdf_inspector_runs_for_pdfs_only(
    client: TestClient,
    db_engine: Engine,
    settings: Settings,
    store: SpyStore,
    data: bytes | None,
    file_name: str,
    extra: dict[str, str],
    calls: int,
) -> None:
    _, rid = upload(client, db_engine, data, file_name, **extra)
    run, _ = runner(db_engine, settings, store)
    inspector = SpyInspector()
    scan = make_source_scan_handler(
        settings, store, lambda: SqlUnitOfWork(db_engine), inspector=inspector
    )
    assert run.run_once({"source.scan": scan})
    assert revision(db_engine, rid).state == "READY"
    assert inspector.calls == calls
    if not calls:
        assert manifest_of(db_engine, rid) is None


def manifest_of(engine: Engine, rid: uuid.UUID) -> Any:
    return row(engine, "SELECT page_manifest FROM source_revisions WHERE id = :i", i=rid)[0][0]


def test_pdf_manifest_is_stored_with_the_ready_commit_and_matches_the_contract(
    client: TestClient, db_engine: Engine, settings: Settings, store: SpyStore
) -> None:
    _, rid = upload(client, db_engine)
    run, registry = runner(db_engine, settings, store)
    assert run.run_once(registry)
    assert revision(db_engine, rid).state == "READY"
    stored = manifest_of(db_engine, rid)
    assert [(p["pageIndex"], p["width"], p["height"], p["rotation"]) for p in stored["pages"]] == [
        (1, 595.0, 842.0, 0),
        (2, 1191.0, 842.0, 0),
        (3, 595.0, 842.0, 90),
    ]
    wrapped = {"documentRevisionId": str(uuid.uuid4()), **stored}
    assert get_registry().validate("page-manifest", wrapped) == []


def reject_reason(engine: Engine, rid: uuid.UUID) -> tuple[str, str | None, Any]:
    state, reason, _, _ = revision(engine, rid)
    return state, reason, manifest_of(engine, rid)


@pytest.mark.parametrize(
    ("data", "pages_limit", "reason"),
    [
        (b"%PDF-1.7\n" + b"garbage \x00\xff" * 50, None, "PDF_UNREADABLE"),
        (pdf_bytes(three_pages(), password="secret"), None, "PDF_ENCRYPTED"),
        (pdf_bytes(three_pages()), "2", "PDF_TOO_MANY_PAGES"),
    ],
)
def test_unusable_pdf_ends_rejected_with_reason_and_object_deleted(
    client: TestClient,
    db_engine: Engine,
    env: dict[str, str],
    store: SpyStore,
    data: bytes,
    pages_limit: str | None,
    reason: str,
) -> None:
    extra_env = {} if pages_limit is None else {"NANOBIM_PDF_MAX_PAGES": pages_limit}
    settings = Settings.from_env({**env, **extra_env})
    _, rid = upload(client, db_engine, data)
    key = row(db_engine, "SELECT object_key FROM source_revisions WHERE id = :i", i=rid)[0][0]
    run, registry = runner(db_engine, settings, store)
    assert run.run_once(registry)
    assert reject_reason(db_engine, rid) == ("REJECTED", reason, None)
    assert list(store.list(key)) == []


@pytest.mark.parametrize(
    ("data", "state", "reason"),
    [
        (PNG, "READY", None),
        (pdf_bytes(three_pages()), "REJECTED", "CONTENT_TYPE_MISMATCH"),
    ],
)
def test_issue_evidence_png_scan_end_to_end(
    client: TestClient,
    db_engine: Engine,
    settings: Settings,
    store: SpyStore,
    data: bytes,
    state: str,
    reason: str | None,
) -> None:
    _, rid = upload(
        client,
        db_engine,
        data,
        "viewpoint-x.png",
        purpose="ISSUE_EVIDENCE",
        mimeType="image/png",
    )
    run, registry = runner(db_engine, settings, store)
    assert run.run_once(registry)
    got_state, got_reason, _, _ = revision(db_engine, rid)
    assert (got_state, got_reason) == (state, reason)

"""createIssue on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError, OperationalError

from nanobim_backend.api.main import create_app
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.issues import create_issue
from nanobim_backend.app.jobs import accept_job
from nanobim_backend.app.ports import CheckFindingRow, CheckRunRow, ModelSnapshotRow, ViewpointRow
from nanobim_backend.domain.capabilities import ISSUE_MANAGE
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_check_runs_repo import SPEC as CHECK_SPEC
from tests.test_viewpoints_create import World


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def setup(
    engine: Engine, role: str = "REVIEWER"
) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str, uuid.UUID]:
    """Tenant, project, caller id, caller sub, and an ENGINEER assignee."""
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    assignee, _ = user(engine, t)
    member(engine, t, pid, assignee, "ENGINEER")
    return t, pid, uid, sub, assignee


def body(assignee: uuid.UUID, **extra: Any) -> dict[str, Any]:
    return {
        "title": "Crack",
        "description": "Near column C3",
        "severity": "HIGH",
        "assigneeId": str(assignee),
        "source": {"kind": "GENERAL"},
        **extra,
    }


def post(
    client: TestClient, pid: uuid.UUID, sub: str, payload: Any, key: str | None = None
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/projects/{pid}/issues",
        json=payload,
        headers={**token(sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def count(engine: Engine, sql: str, **params: Any) -> int:
    with engine.begin() as conn:
        return int(conn.execute(text(sql), params).scalar_one())


def totals(engine: Engine, pid: uuid.UUID) -> tuple[int, int, int, int]:
    p = {"p": pid}
    return (
        count(engine, "SELECT count(*) FROM issues WHERE project_id = :p", **p),
        count(engine, "SELECT count(*) FROM events WHERE project_id = :p", **p),
        count(engine, "SELECT count(*) FROM notifications WHERE project_id = :p", **p),
        count(engine, "SELECT count(*) FROM audit_records WHERE project_id = :p", **p),
    )


def test_reviewer_creates_issue_with_events_notification_and_audit(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, uid, sub, assignee = setup(db_engine)
    resp = post(client, pid, sub, body(assignee, dueDate="2020-01-01"))
    assert resp.status_code == 201, resp.text
    conforms(client, "createIssue", resp)
    assert resp.headers["ETag"]
    issue = resp.json()
    assert issue["status"] == "OPEN" and issue["revision"] == 1
    assert issue["assigneeId"] == str(assignee)
    assert issue["description"] == "Near column C3"
    assert issue["severity"] == "HIGH"
    assert issue["dueDate"] == "2020-01-01"
    assert issue["createdBy"] == str(uid)
    assert issue["updatedAt"] == issue["createdAt"]
    with db_engine.begin() as conn:
        events = conn.execute(
            text(
                "SELECT event_id, type, aggregate_id, aggregate_revision, payload FROM events "
                "WHERE project_id = :p ORDER BY seq"
            ),
            {"p": pid},
        ).all()
        notes = conn.execute(
            text("SELECT recipient_id, event_id, type, issue_id FROM notifications")
        ).all()
        created_by: Any = conn.execute(
            text("SELECT created_by FROM issues WHERE id = :i"), {"i": issue["id"]}
        ).scalar_one()
    assert created_by == uid
    assert [e.type for e in events] == ["issue.created", "issue.assigned"]
    assert all(str(e.aggregate_id) == issue["id"] and e.aggregate_revision == 1 for e in events)
    assert events[0].payload == {"issueId": issue["id"], "status": "OPEN"}
    assert events[1].payload == {"issueId": issue["id"]}
    assert len(notes) == 1
    assert notes[0].recipient_id == assignee and notes[0].event_id == events[1].event_id
    assert notes[0].type == "issue.assigned" and str(notes[0].issue_id) == issue["id"]
    assert count(db_engine, "SELECT count(*) FROM audit_records WHERE action = 'createIssue'") == 1
    got = client.get(f"/v2/projects/{pid}/issues/{issue['id']}", headers=token(sub))
    assert got.status_code == 200 and got.headers["ETag"] == resp.headers["ETag"]


def test_self_assignment_appends_events_but_no_notification(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, uid, sub, _ = setup(db_engine)
    resp = post(client, pid, sub, body(uid))
    assert resp.status_code == 201, resp.text
    assert totals(db_engine, pid) == (1, 2, 0, 1)


def test_failure_after_append_event_leaves_nothing(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, pid, _, sub, assignee = setup(db_engine)

    def fail(*_: Any, **__: Any) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr("nanobim_backend.app.issues.notify", fail)
    failing = TestClient(client.app, raise_server_exceptions=False)
    resp = post(failing, pid, sub, body(assignee))
    assert resp.status_code == 500
    assert totals(db_engine, pid) == (0, 0, 0, 0)


def test_permissions(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub, assignee = setup(db_engine, "ENGINEER")
    assert post(client, pid, sub, body(assignee)).status_code == 403
    _, stranger = user(db_engine, t)
    assert post(client, pid, stranger, body(assignee)).status_code == 404
    archived = project(db_engine, t, archived=True)
    uid, sub2 = user(db_engine, t)
    member(db_engine, t, archived, uid, "REVIEWER")
    resp = post(client, archived, sub2, body(assignee))
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"
    assert totals(db_engine, pid) == (0, 0, 0, 0)


def test_ineligible_assignees_are_422(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub, _ = setup(db_engine)
    viewer, _ = user(db_engine, t)
    member(db_engine, t, pid, viewer, "VIEWER")
    inactive_member, _ = user(db_engine, t)
    member(db_engine, t, pid, inactive_member, "ENGINEER", active=False)
    inactive_user, _ = user(db_engine, t, active=False)
    member(db_engine, t, pid, inactive_user, "ENGINEER")
    foreign_tenant = tenant(db_engine)
    foreign, _ = user(db_engine, foreign_tenant)
    non_member, _ = user(db_engine, t)
    for who in (viewer, inactive_member, inactive_user, foreign, non_member, uuid.uuid4()):
        resp = post(client, pid, sub, body(who))
        assert resp.status_code == 422, who
        assert resp.json()["code"] == "VALIDATION_FAILED"
        assert resp.json()["fieldErrors"][0]["path"] == "/body/assigneeId"
    assert totals(db_engine, pid) == (0, 0, 0, 0)


def test_unverifiable_sources_are_422(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub, assignee = setup(db_engine)
    resp = post(client, pid, sub, body(assignee, source={"kind": "DOCUMENT"}))
    assert resp.status_code == 422
    assert resp.json()["code"] == "ISSUE_SOURCE_UNAVAILABLE"
    assert resp.json()["fieldErrors"][0]["path"] == "/body/source/kind"
    resp = post(client, pid, sub, body(assignee, findingId=str(uuid.uuid4())))
    assert resp.status_code == 422
    assert resp.json()["fieldErrors"][0]["path"] == "/body/findingId"
    assert totals(db_engine, pid) == (0, 0, 0, 0)


class Model:
    """A project with a reviewer, an engineer assignee, a binding and a viewpoint of it."""

    def __init__(self, engine: Engine) -> None:
        self.engine = engine
        self.w = World(engine)
        self.pid, self.sub = self.w.pid, self.w.sub
        self.assignee, _ = user(engine, self.w.tenant)
        member(engine, self.w.tenant, self.pid, self.assignee, "ENGINEER")
        self.binding = self.w.binding()

    def viewpoint(
        self, binding: uuid.UUID | None = None, pid: uuid.UUID | None = None
    ) -> uuid.UUID:
        w = self.w
        pid = pid or self.pid
        binding = binding or (self.binding if pid == self.pid else w.binding(pid=pid))
        payload = w.body(w.revision(pid=pid), binding)
        vid = uuid.uuid4()
        with SqlUnitOfWork(self.engine) as uow:
            uow.viewpoints.insert(
                ViewpointRow(
                    id=vid,
                    tenant_id=w.tenant,
                    project_id=pid,
                    image_revision_id=uuid.UUID(payload["imageRevisionId"]),
                    image_sha256=payload["imageSha256"],
                    captured_at=datetime(2026, 10, 14, 10, tzinfo=UTC),
                    source_kind="REVIT_CAPTURE",
                    target=payload["target"],
                    binding_id=binding,
                    created_by=w.uid,
                    created_at=datetime(2026, 10, 14, 11, tzinfo=UTC),
                )
            )
        return vid

    def other_project(self) -> uuid.UUID:
        pid = project(self.engine, self.w.tenant)
        member(self.engine, self.w.tenant, pid, self.w.uid, "REVIEWER")
        return pid

    def body(self, viewpoint: uuid.UUID | None, **source: Any) -> dict[str, Any]:
        src = {"kind": "MODEL", "bindingId": str(self.binding), **source}
        extra = {} if viewpoint is None else {"viewpointId": str(viewpoint)}
        return body(self.assignee, source=src, **extra)


def test_model_issue_stores_and_returns_binding_and_viewpoint(
    client: TestClient, db_engine: Engine
) -> None:
    m = Model(db_engine)
    vid = m.viewpoint()
    resp = post(client, m.pid, m.sub, m.body(vid))
    assert resp.status_code == 201, resp.text
    conforms(client, "createIssue", resp)
    issue = resp.json()
    assert issue["viewpointId"] == str(vid)
    assert issue["source"] == {"kind": "MODEL", "bindingId": str(m.binding)}
    with db_engine.begin() as conn:
        row = conn.execute(
            text("SELECT source_kind, source_binding_id, viewpoint_id FROM issues WHERE id = :i"),
            {"i": issue["id"]},
        ).one()
        created: Any = conn.execute(
            text("SELECT payload FROM events WHERE type = 'issue.created' AND project_id = :p"),
            {"p": m.pid},
        ).scalar_one()
        reason: Any = conn.execute(
            text(
                "SELECT reason FROM audit_records WHERE action = 'createIssue' AND entity_id = :i"
            ),
            {"i": issue["id"]},
        ).scalar_one()
    assert (row.source_kind, row.source_binding_id, row.viewpoint_id) == ("MODEL", m.binding, vid)
    assert created == {"issueId": issue["id"], "status": "OPEN"}
    assert str(vid) in reason
    got = client.get(f"/v2/projects/{m.pid}/issues/{issue['id']}", headers=token(m.sub))
    assert got.json() == issue
    conforms(client, "getIssue", got)
    listed = client.get(f"/v2/projects/{m.pid}/issues", headers=token(m.sub))
    conforms(client, "listIssues", listed)
    assert listed.json()["items"] == [issue]


@pytest.mark.parametrize(
    ("case", "path", "code"),
    [
        ("no_viewpoint", "/body/viewpointId", "VALIDATION_FAILED"),
        ("no_binding", "/body/source/bindingId", "VALIDATION_FAILED"),
        ("unknown_binding", "/body/source/bindingId", "ISSUE_SOURCE_UNAVAILABLE"),
        ("other_project_binding", "/body/source/bindingId", "ISSUE_SOURCE_UNAVAILABLE"),
        ("other_project_viewpoint", "/body/viewpointId", "ISSUE_SOURCE_UNAVAILABLE"),
        ("unknown_viewpoint", "/body/viewpointId", "ISSUE_SOURCE_UNAVAILABLE"),
        ("other_binding_viewpoint", "/body/viewpointId", "ISSUE_SOURCE_UNAVAILABLE"),
        ("snapshot", "/body/source/snapshotId", "ISSUE_SOURCE_UNAVAILABLE"),
        ("document_revision", "/body/source/documentRevisionId", "ISSUE_SOURCE_UNAVAILABLE"),
        ("page_index", "/body/source/pageIndex", "ISSUE_SOURCE_UNAVAILABLE"),
        ("finding", "/body/findingId", "ISSUE_SOURCE_UNAVAILABLE"),
    ],
)
def test_bad_model_sources_are_422_and_write_nothing(
    client: TestClient, db_engine: Engine, case: str, path: str, code: str
) -> None:
    m = Model(db_engine)
    other = m.other_project()
    vid = m.viewpoint()
    payload = m.body(vid)
    if case == "no_viewpoint":
        payload = m.body(None)
    elif case == "no_binding":
        del payload["source"]["bindingId"]
    elif case == "unknown_binding":
        payload["source"]["bindingId"] = str(uuid.uuid4())
    elif case == "other_project_binding":
        payload["source"]["bindingId"] = str(m.w.binding(pid=other))
    elif case == "other_project_viewpoint":
        payload["viewpointId"] = str(m.viewpoint(pid=other))
    elif case == "unknown_viewpoint":
        payload["viewpointId"] = str(uuid.uuid4())
    elif case == "other_binding_viewpoint":
        payload["viewpointId"] = str(m.viewpoint(binding=m.w.binding()))
    elif case == "snapshot":
        payload["source"]["snapshotId"] = str(uuid.uuid4())
    elif case == "document_revision":
        payload["source"]["documentRevisionId"] = str(uuid.uuid4())
    elif case == "page_index":
        payload["source"]["pageIndex"] = 1
    else:
        payload["findingId"] = str(uuid.uuid4())
    resp = post(client, m.pid, m.sub, payload)
    assert resp.status_code == 422, resp.text
    assert resp.json()["code"] == code
    assert resp.json()["fieldErrors"][0]["path"] == path
    assert totals(db_engine, m.pid) == (0, 0, 0, 0)


def test_model_issue_still_checks_the_assignee(client: TestClient, db_engine: Engine) -> None:
    m = Model(db_engine)
    outsider, _ = user(db_engine, m.w.tenant)
    payload = m.body(m.viewpoint())
    payload["assigneeId"] = str(outsider)
    resp = post(client, m.pid, m.sub, payload)
    assert resp.status_code == 422
    assert resp.json()["fieldErrors"][0]["path"] == "/body/assigneeId"
    assert totals(db_engine, m.pid) == (0, 0, 0, 0)


def test_general_issue_with_viewpoint(client: TestClient, db_engine: Engine) -> None:
    m = Model(db_engine)
    other = m.other_project()
    vid = m.viewpoint()
    resp = post(client, m.pid, m.sub, body(m.assignee, viewpointId=str(vid)))
    assert resp.status_code == 201, resp.text
    conforms(client, "createIssue", resp)
    assert resp.json()["viewpointId"] == str(vid)
    assert resp.json()["source"] == {"kind": "GENERAL"}
    foreign = post(client, m.pid, m.sub, body(m.assignee, viewpointId=str(m.viewpoint(pid=other))))
    assert foreign.status_code == 422
    assert foreign.json()["code"] == "ISSUE_SOURCE_UNAVAILABLE"
    assert foreign.json()["fieldErrors"][0]["path"] == "/body/viewpointId"
    plain = post(client, m.pid, m.sub, body(m.assignee))
    assert plain.status_code == 201 and "viewpointId" not in plain.json()


def test_changed_viewpoint_under_same_key_conflicts(client: TestClient, db_engine: Engine) -> None:
    m = Model(db_engine)
    first_vp, second_vp = m.viewpoint(), m.viewpoint()
    key = str(uuid.uuid4())
    first = post(client, m.pid, m.sub, m.body(first_vp), key)
    again = post(client, m.pid, m.sub, m.body(first_vp), key)
    assert first.status_code == again.status_code == 201 and again.json() == first.json()
    other = post(client, m.pid, m.sub, m.body(second_vp), key)
    assert other.status_code == 409 and other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_invalid_body_is_400(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub, assignee = setup(db_engine)
    assert post(client, pid, sub, body(assignee, severity="NOPE")).status_code == 400
    assert post(client, pid, sub, {"title": "x"}).status_code == 400


def test_replay_returns_same_body_and_different_body_conflicts(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, _, sub, assignee = setup(db_engine)
    key = str(uuid.uuid4())
    first = post(client, pid, sub, body(assignee), key)
    again = post(client, pid, sub, body(assignee), key)
    assert first.status_code == again.status_code == 201
    assert again.json() == first.json() and again.json()["code"] == "ISS-1"
    assert again.headers["ETag"] == first.headers["ETag"]
    assert totals(db_engine, pid) == (1, 2, 1, 1)
    other = post(client, pid, sub, body(assignee, title="Other"), key)
    assert other.status_code == 409 and other.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert totals(db_engine, pid) == (1, 2, 1, 1)
    # The replay took no number: the next new create gets ISS-2.
    assert post(client, pid, sub, body(assignee, title="Next")).json()["code"] == "ISS-2"


def _create_with_stale_scope(engine: Engine, scope: ProjectScope, assignee: uuid.UUID) -> AppError:
    uow = SqlUnitOfWork(engine)
    with pytest.raises(AppError) as exc, uow:
        create_issue(uow, scope, body(assignee), uuid.uuid4())
    return exc.value


def test_authorization_is_decided_again_under_the_project_lock(db_engine: Engine) -> None:
    t, pid, uid, _, assignee = setup(db_engine)
    # What the route computed before another transaction changed the caller or the project.
    scope = ProjectScope(t, pid, uid, frozenset({ISSUE_MANAGE}))
    caller = {"p": pid, "u": uid}
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET roles = '{ENGINEER}' "
                "WHERE project_id = :p AND user_id = :u"
            ),
            caller,
        )
    assert _create_with_stale_scope(db_engine, scope, assignee).status == 403
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET roles = '{REVIEWER}', active = false "
                "WHERE project_id = :p AND user_id = :u"
            ),
            caller,
        )
    assert _create_with_stale_scope(db_engine, scope, assignee).status == 404
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET active = true "
                "WHERE project_id = :p AND user_id = :u"
            ),
            caller,
        )
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": pid})
    assert _create_with_stale_scope(db_engine, scope, assignee).code == "PROJECT_ARCHIVED"
    assert totals(db_engine, pid) == (0, 0, 0, 0)


def test_create_blocks_a_concurrent_archive_until_it_commits(db_engine: Engine) -> None:
    t, pid, uid, _, assignee = setup(db_engine)
    scope = ProjectScope(t, pid, uid, frozenset({ISSUE_MANAGE}))
    with SqlUnitOfWork(db_engine) as uow:
        create_issue(uow, scope, body(assignee), uuid.uuid4())
        with (
            pytest.raises(OperationalError, match="lock timeout"),
            db_engine.begin() as writer,
        ):
            writer.execute(text("SET LOCAL lock_timeout = '200ms'"))
            writer.execute(
                text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": pid}
            )
    assert totals(db_engine, pid) == (1, 2, 1, 1)


def _insert_issue_with_viewpoint(
    engine: Engine, tenant_id: uuid.UUID, pid: uuid.UUID, assignee: uuid.UUID, vid: uuid.UUID
) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO issues (id, tenant_id, project_id, title, severity, assignee_id, "
                "source_kind, viewpoint_id) VALUES (:i, :t, :p, 't', 'LOW', :a, 'GENERAL', :v)"
            ),
            {"i": uuid.uuid4(), "t": tenant_id, "p": pid, "a": assignee, "v": vid},
        )


def test_database_rejects_viewpoint_of_another_project_or_tenant(db_engine: Engine) -> None:
    m = Model(db_engine)
    _insert_issue_with_viewpoint(db_engine, m.w.tenant, m.pid, m.assignee, m.viewpoint())
    other_project_vp = m.viewpoint(pid=m.other_project())
    with pytest.raises(IntegrityError):
        _insert_issue_with_viewpoint(db_engine, m.w.tenant, m.pid, m.assignee, other_project_vp)
    foreign = Model(db_engine)  # another tenant, with its own project and viewpoint
    with pytest.raises(IntegrityError):
        _insert_issue_with_viewpoint(db_engine, m.w.tenant, m.pid, m.assignee, foreign.viewpoint())


def _insert_issue_with_binding(
    engine: Engine,
    tenant_id: uuid.UUID,
    pid: uuid.UUID,
    assignee: uuid.UUID,
    binding: uuid.UUID | None,
) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO issues (id, tenant_id, project_id, title, severity, assignee_id, "
                "source_kind, source_binding_id) VALUES (:i, :t, :p, 't', 'LOW', :a, 'GENERAL', :b)"
            ),
            {"i": uuid.uuid4(), "t": tenant_id, "p": pid, "a": assignee, "b": binding},
        )


def test_database_rejects_source_binding_of_another_project_tenant_or_nonexistent(
    db_engine: Engine,
) -> None:
    m = Model(db_engine)
    _insert_issue_with_binding(db_engine, m.w.tenant, m.pid, m.assignee, None)
    _insert_issue_with_binding(db_engine, m.w.tenant, m.pid, m.assignee, m.binding)
    other_pid = m.other_project()
    foreign = Model(db_engine)
    for bad in (m.w.binding(pid=other_pid), foreign.binding, uuid.uuid4()):
        with pytest.raises(IntegrityError):
            _insert_issue_with_binding(db_engine, m.w.tenant, m.pid, m.assignee, bad)


def test_issue_insert_stores_optional_finding_fingerprint(db_engine: Engine) -> None:
    m = Model(db_engine)
    fingerprint = "ab" * 32
    with SqlUnitOfWork(db_engine) as uow:
        stored = [
            uow.issues.insert(
                uuid.uuid4(),
                m.w.tenant,
                m.pid,
                title="t",
                description="",
                severity="LOW",
                assignee_id=m.assignee,
                created_by=m.w.uid,
                due_date=None,
                source_kind="GENERAL",
                finding_fingerprint=fp,
            )
            for fp in (None, fingerprint)
        ]
    assert [row.finding_fingerprint for row in stored] == [None, fingerprint]
    with SqlUnitOfWork(db_engine) as uow:
        again = uow.issues.get(m.w.tenant, m.pid, stored[1].id)
    assert again is not None and again.finding_fingerprint == fingerprint


def test_migration_0028_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE issues_0028_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/issues_0028_roundtrip")
    probe = text(
        "SELECT count(*) FROM pg_constraint WHERE conname IN "
        "('fk_issues_viewpoint', 'fk_issues_source_binding')"
    )
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(probe).scalar_one() == 2
            command.downgrade(config, "0027")
            conn.commit()
            assert conn.execute(probe).scalar_one() == 0
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(probe).scalar_one() == 2
    finally:
        engine.dispose()
    assert ScriptDirectory.from_config(config).get_heads() == ["0034"]


# ---- findingId (#582) ----


def make_finding(
    m: Model,
    *,
    status: str = "FAIL",
    fingerprint: str = "c" * 64,
    snapshot: uuid.UUID | None = None,
    pid: uuid.UUID | None = None,
) -> tuple[uuid.UUID, uuid.UUID]:
    """Store a snapshot (unless given), a check run on it and one finding; (finding, snapshot)."""
    pid = pid or m.pid
    binding = m.binding if pid == m.pid else m.w.binding(pid=pid)
    if snapshot is None:
        snapshot = uuid.uuid4()
        snap = ModelSnapshotRow(
            id=snapshot,
            tenant_id=m.w.tenant,
            project_id=pid,
            binding_id=binding,
            session_id=uuid.uuid4(),
            document_key="K1",
            revit_build="24.1",
            epoch_start=1,
            epoch_end=1,
            scope_hash="a" * 64,
            scope={},
            fields={},
            state="COMPLETE",
            declared_state="COMPLETE",
            coverage={},
            element_count=1,
            page_count=1,
            content_sha256="a" * 64,
            created_at=NOW,
            completed_at=NOW,
            created_by=m.w.uid,
        )
        with SqlUnitOfWork(m.engine) as uow:
            uow.model_snapshots.insert(snap)
    job = accept_job(SqlUnitOfWork(m.engine), m.w.tenant, pid, m.w.uid, CHECK_SPEC, uuid.uuid4())
    run = CheckRunRow(
        tenant_id=m.w.tenant,
        project_id=pid,
        id=job,
        snapshot_id=snapshot,
        ruleset_version_id=uuid.UUID("00000000-0000-4000-8000-0000000005a0"),
        scope_hash="a" * 64,
        coverage=None,
        rule_summaries=None,
        finding_count=None,
        created_at=NOW,
        created_by=m.w.uid,
        completed_at=None,
    )
    with SqlUnitOfWork(m.engine) as uow:
        uow.check_runs.insert_run(run)
    finding = CheckFindingRow(
        tenant_id=m.w.tenant,
        project_id=pid,
        run_id=job,
        ordinal=1,
        id=uuid.uuid4(),
        rule_version_id=uuid.uuid4(),
        rule_id="mark-bat-buoc",
        rule_version=1,
        status=status,
        severity="HIGH",
        element_unique_id="el-1",
        document_key="K1",
        actual=None,
        expected="non-empty",
        reason=None,
        related_unique_ids=[],
        fingerprint=fingerprint,
    )
    with SqlUnitOfWork(m.engine) as uow:
        uow.check_runs.insert_findings_bulk([finding])
    return finding.id, snapshot


def finding_body(m: Model, finding: uuid.UUID, snapshot: uuid.UUID | None, **extra: Any) -> Any:
    source = {} if snapshot is None else {"snapshotId": str(snapshot)}
    payload = m.body(None, **source)
    payload["findingId"] = str(finding)
    payload.update(extra)
    return payload


def test_finding_issue_stores_link_and_fingerprint(client: TestClient, db_engine: Engine) -> None:
    m = Model(db_engine)
    fid, snap = make_finding(m, fingerprint="d" * 64)
    resp = post(client, m.pid, m.sub, finding_body(m, fid, snap))
    assert resp.status_code == 201, resp.text
    conforms(client, "createIssue", resp)
    issue = resp.json()
    assert issue["findingId"] == str(fid)
    assert issue["source"]["snapshotId"] == str(snap)
    with db_engine.begin() as conn:
        row = conn.execute(
            text(
                "SELECT finding_id, finding_fingerprint, source_snapshot_id FROM issues "
                "WHERE id = :i"
            ),
            {"i": issue["id"]},
        ).one()
        reason: Any = conn.execute(
            text("SELECT reason FROM audit_records WHERE entity_id = :i"), {"i": issue["id"]}
        ).scalar_one()
    assert (row.finding_id, row.finding_fingerprint, row.source_snapshot_id) == (
        fid,
        "d" * 64,
        snap,
    )
    assert f"findingId={fid}" in reason
    got = client.get(f"/v2/projects/{m.pid}/issues/{issue['id']}", headers=token(m.sub))
    assert got.json()["findingId"] == str(fid)
    plain = post(client, m.pid, m.sub, body(m.assignee))
    assert plain.json()["findingId"] is None


def test_finding_issue_viewpoint_rules(client: TestClient, db_engine: Engine) -> None:
    m = Model(db_engine)
    fid, snap = make_finding(m)
    bad = finding_body(m, fid, snap, viewpointId=str(m.viewpoint(binding=m.w.binding())))
    resp = post(client, m.pid, m.sub, bad)
    assert resp.status_code == 422
    assert resp.json()["fieldErrors"][0]["path"] == "/body/viewpointId"
    good = finding_body(m, fid, snap, viewpointId=str(m.viewpoint()))
    assert post(client, m.pid, m.sub, good).status_code == 201


@pytest.mark.parametrize("case", ["not_evaluated", "other_project", "unknown"])
def test_unusable_findings_are_422(client: TestClient, db_engine: Engine, case: str) -> None:
    m = Model(db_engine)
    snap: uuid.UUID | None = None
    if case == "not_evaluated":
        fid, snap = make_finding(m, status="NOT_EVALUATED")
    elif case == "other_project":
        fid, snap = make_finding(m, pid=m.other_project())
    else:
        fid = uuid.uuid4()
    resp = post(client, m.pid, m.sub, finding_body(m, fid, snap))
    assert resp.status_code == 422, resp.text
    assert resp.json()["fieldErrors"][0]["path"] == "/body/findingId"
    assert totals(db_engine, m.pid)[0] == 0


def test_finding_source_mismatches_are_422(client: TestClient, db_engine: Engine) -> None:
    m = Model(db_engine)
    fid, snap = make_finding(m)
    cases = [
        (finding_body(m, fid, uuid.uuid4()), "/body/source/snapshotId"),
        (finding_body(m, fid, snap), "/body/source/bindingId"),
        (finding_body(m, fid, snap), "/body/source/kind"),
    ]
    cases[1][0]["source"]["bindingId"] = str(m.w.binding())
    cases[2][0]["source"] = {"kind": "GENERAL"}
    for payload, path in cases:
        resp = post(client, m.pid, m.sub, payload)
        assert resp.status_code == 422, resp.text
        assert resp.json()["fieldErrors"][0]["path"] == path
    resp = post(client, m.pid, m.sub, m.body(m.viewpoint(), snapshotId=str(snap)))
    assert resp.status_code == 422 and resp.json()["code"] == "ISSUE_SOURCE_UNAVAILABLE"
    assert resp.json()["fieldErrors"][0]["path"] == "/body/source/snapshotId"
    resp = post(client, m.pid, m.sub, body(m.assignee, duplicateReason="because"))
    assert resp.status_code == 422
    assert resp.json()["fieldErrors"][0]["path"] == "/body/duplicateReason"
    assert totals(db_engine, m.pid)[0] == 0


def test_duplicate_finding_is_409_unless_reason_or_closed(
    client: TestClient, db_engine: Engine
) -> None:
    m = Model(db_engine)
    first_fid, first_snap = make_finding(m)
    first = post(client, m.pid, m.sub, finding_body(m, first_fid, first_snap))
    assert first.status_code == 201
    later_fid, later_snap = make_finding(m)  # a later run, same fingerprint
    payload = finding_body(m, later_fid, later_snap)
    dup = post(client, m.pid, m.sub, payload)
    assert dup.status_code == 409, dup.text
    assert dup.json()["code"] == "FINDING_ALREADY_LINKED"
    assert dup.json()["details"] == {"issueId": first.json()["id"]}
    conforms(client, "createIssue", dup)
    assert totals(db_engine, m.pid)[0] == 1
    second = post(client, m.pid, m.sub, {**payload, "duplicateReason": "split by floor"})
    assert second.status_code == 201, second.text
    with db_engine.begin() as conn:
        reason: Any = conn.execute(
            text("SELECT reason FROM audit_records WHERE entity_id = :i"),
            {"i": second.json()["id"]},
        ).scalar_one()
        conn.execute(
            text("UPDATE issues SET status = 'CLOSED' WHERE project_id = :p"), {"p": m.pid}
        )
    assert "duplicateReason=split by floor" in reason
    assert f"duplicateOf={first.json()['id']}" in reason
    assert post(client, m.pid, m.sub, payload).status_code == 201


def test_replay_of_finding_create_returns_first_result(
    client: TestClient, db_engine: Engine
) -> None:
    m = Model(db_engine)
    fid, snap = make_finding(m)
    payload = finding_body(m, fid, snap)
    key = str(uuid.uuid4())
    first = post(client, m.pid, m.sub, payload, key=key)
    again = post(client, m.pid, m.sub, payload, key=key)
    assert first.status_code == again.status_code == 201
    assert again.json() == first.json()
    assert totals(db_engine, m.pid)[0] == 1


def test_finding_issue_requires_issue_manage_before_lookup(db_engine: Engine) -> None:
    m = Model(db_engine)
    fid, snap = make_finding(m, status="NOT_EVALUATED")
    engineer, _ = user(db_engine, m.w.tenant)
    member(db_engine, m.w.tenant, m.pid, engineer, "ENGINEER")
    scope = ProjectScope(m.w.tenant, m.pid, engineer, frozenset())
    with SqlUnitOfWork(db_engine) as uow, pytest.raises(AppError) as err:
        create_issue(uow, scope, finding_body(m, fid, snap), uuid.uuid4())
    assert err.value.status == 403


def test_concurrent_finding_creates_yield_one_201_and_one_409(db_engine: Engine) -> None:
    m = Model(db_engine)
    fid, snap = make_finding(m)
    scope = ProjectScope(m.w.tenant, m.pid, m.w.uid, frozenset({ISSUE_MANAGE}))
    payload = finding_body(m, fid, snap)

    def attempt() -> int:
        try:
            with SqlUnitOfWork(db_engine) as uow:
                create_issue(uow, scope, payload, uuid.uuid4())
        except AppError as exc:
            return exc.status
        return 201

    blocked = (
        "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() "
        "AND cardinality(pg_blocking_pids(pid)) > 0"
    )
    # Both creates must queue on the project row lock before either can decide, so the test
    # proves the lock serialises the fingerprint check instead of relying on thread timing.
    with ThreadPoolExecutor(2) as pool:
        with db_engine.connect() as holder:
            holder.execute(text("SELECT 1 FROM projects WHERE id = :p FOR UPDATE"), {"p": m.pid})
            try:
                futures = [pool.submit(attempt), pool.submit(attempt)]
                with db_engine.connect().execution_options(
                    isolation_level="AUTOCOMMIT"
                ) as observer:
                    deadline = time.monotonic() + 15
                    while observer.execute(text(blocked)).scalar_one() < 2:
                        assert time.monotonic() < deadline, "creates never blocked on the lock"
            finally:
                holder.commit()
        results = sorted(f.result(timeout=30) for f in futures)
    assert results == [201, 409]
    assert totals(db_engine, m.pid)[0] == 1

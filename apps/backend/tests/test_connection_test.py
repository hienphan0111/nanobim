"""testConnection through a real PostgreSQL with a fake ProviderProbe."""

from __future__ import annotations

import base64
import logging
import threading
import time
import uuid
from collections.abc import Callable, Mapping
from typing import Any

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine, create_engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app import connection_tests
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.ports import ProbeOutcome
from nanobim_backend.domain.settings import effective_hash, public_values
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys, member, tenant, token, user
from tests.test_projects_read import check, make_project
from tests.test_settings_get import scope
from tests.test_settings_save import ADMIN, CIPHER, KEY, count, put_cred, save

KEK = base64.b64encode(bytes(range(32))).decode()
VALUES = {
    "provider.kind": "anthropic",
    "provider.model.default": "claude-x",
    "provider.baseUrl": "https://llm.example.test",
}


class FakeProbe:
    def __init__(self) -> None:
        self.outcome: ProbeOutcome | Exception = ProbeOutcome("READY")
        self.hook: Callable[[], None] | None = None
        self.calls: list[tuple[str, str | None, str, str]] = []

    def probe(
        self, provider_kind: str, base_url: str | None, model: str, api_key: str
    ) -> ProbeOutcome:
        self.calls.append((provider_kind, base_url, model, api_key))
        if self.hook is not None:
            self.hook()
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


def make_client(
    env: dict[str, str], engine: Engine, probe: FakeProbe, kek: bool = True
) -> TestClient:
    extra = {"NANOBIM_CREDENTIAL_KEK": KEK} if kek else {}
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER, **extra})
    app = create_app(settings, signing_keys=Keys(), provider_probe=probe)
    cipher = app.state.credential_cipher
    app.state.uow_factory = lambda: SqlUnitOfWork(engine, cipher)
    app.state.clock = lambda: NOW
    return TestClient(app)


@pytest.fixture
def probe() -> FakeProbe:
    return FakeProbe()


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine, probe: FakeProbe) -> TestClient:
    return make_client(env, db_engine, probe)


def chash(values: Mapping[str, object]) -> str:
    return effective_hash(public_values("TENANT", values))


def body(
    sid: uuid.UUID, values: Mapping[str, object] | None = None, **over: object
) -> dict[str, Any]:
    return {
        "configHash": chash(VALUES if values is None else values),
        "profileId": str(sid),
        "kind": "PROVIDER",
        "syntheticOnly": "REQUIRED",
        **over,
    }


def post(
    client: TestClient,
    sub: str,
    sid: uuid.UUID,
    payload: Any,
    key: uuid.UUID | bool | None = None,
    claims: dict[str, Any] | None = ADMIN,
) -> Response:
    headers = {**token(sub, claims=claims)}
    if key is not False:
        headers["Idempotency-Key"] = str(key if isinstance(key, uuid.UUID) else uuid.uuid4())
    resp: Response = client.post(
        f"/v2/settings/{sid}/connection-tests", json=payload, headers=headers
    )
    check(client, resp, "testConnection")
    return resp


def setup(
    engine: Engine,
    values: Mapping[str, object] | None = None,
    refs: tuple[str, ...] = ("anthropic",),
) -> tuple[uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    sid = scope(engine, t, "TENANT", t, VALUES if values is None else values)
    _, sub = user(engine, t)
    ids = [uuid.UUID(put_cred(engine, t, kind)[len("cred_") :]) for kind in refs]
    with SqlUnitOfWork(engine, CIPHER) as uow:
        uow.provider_credentials.attach(t, sid, ids)
    return t, sid, sub


def audits(engine: Engine, sid: uuid.UUID) -> list[str]:
    with engine.connect() as conn:
        return [
            r.reason
            for r in conn.execute(
                text(
                    "SELECT reason FROM audit_records WHERE action = 'settings.connection_test' "
                    "AND entity_id = :s"
                ),
                {"s": sid},
            )
        ]


def test_ready_probes_with_saved_values(
    client: TestClient, db_engine: Engine, probe: FakeProbe
) -> None:
    _, sid, sub = setup(db_engine)
    resp = post(client, sub, sid, body(sid))
    assert resp.status_code == 200, resp.text
    out = resp.json()
    assert out["testedConfigHash"] == chash(VALUES)
    assert out["state"] == "READY" and out["capabilities"] == ["provider.chat"]
    assert "error" not in out
    assert probe.calls == [("anthropic", "https://llm.example.test", "claude-x", KEY)]
    assert resp.headers["Cache-Control"] == "no-store"
    (reason,) = audits(db_engine, sid)
    assert '"errorCode": null' in reason and '"state": "READY"' in reason
    assert "llm.example" not in reason and "claude-x" not in reason and KEY not in reason


@pytest.mark.parametrize(
    ("outcome", "code", "retryable", "details"),
    [
        (
            ProbeOutcome("FAILED", "PROVIDER_AUTH_FAILED", False),
            "PROVIDER_AUTH_FAILED",
            False,
            None,
        ),
        (
            ProbeOutcome("FAILED", "PROVIDER_MODEL_NOT_FOUND", False),
            "PROVIDER_MODEL_NOT_FOUND",
            False,
            None,
        ),
        (
            ProbeOutcome("FAILED", "PROVIDER_RATE_LIMITED", True),
            "PROVIDER_RATE_LIMITED",
            True,
            None,
        ),
        (
            ProbeOutcome("FAILED", "PROVIDER_REJECTED", False, 418),
            "PROVIDER_REJECTED",
            False,
            {"httpStatus": 418},
        ),
        (ProbeOutcome("FAILED", "PROVIDER_UNREACHABLE", True), "PROVIDER_UNREACHABLE", True, None),
    ],
)
def test_failed_outcomes(
    client: TestClient,
    db_engine: Engine,
    probe: FakeProbe,
    outcome: ProbeOutcome,
    code: str,
    retryable: bool,
    details: dict[str, int] | None,
) -> None:
    _, sid, sub = setup(db_engine)
    probe.outcome = outcome
    resp = post(client, sub, sid, body(sid))
    assert resp.status_code == 200
    out = resp.json()
    assert out["state"] == "FAILED" and out["capabilities"] == []
    err = out["error"]
    assert err["code"] == code and err["retryable"] is retryable
    assert err.get("details") == details
    assert err["correlationId"] == resp.headers["X-Correlation-Id"]
    assert err["message"].isascii()
    assert f'"errorCode": "{code}"' in audits(db_engine, sid)[0]


@pytest.mark.parametrize("kind", ["MCP", "LOCAL_WORKER"])
def test_other_kinds_are_not_enabled(
    client: TestClient, db_engine: Engine, probe: FakeProbe, kind: str
) -> None:
    _, sid, sub = setup(db_engine)
    resp = post(client, sub, sid, body(sid, kind=kind, configHash="0" * 64))
    assert resp.status_code == 200
    assert resp.json()["state"] == "CAPABILITY_NOT_ENABLED" and resp.json()["capabilities"] == []
    assert resp.json()["testedConfigHash"] == "0" * 64
    assert probe.calls == []
    assert len(audits(db_engine, sid)) == 1


DEADLINE = 10.0


def lock_timeout_engine(engine: Engine) -> Engine:
    """Engine whose sessions give up on a lock after DEADLINE seconds (the blocked side)."""
    return create_engine(engine.url, connect_args={"options": "-c lock_timeout=10000"})


class ConnectionRunner:
    """Runs ``test_connection`` on its own connection so the test can watch it block."""

    def __init__(
        self, engine: Engine, sub: str, sid: uuid.UUID, probe: FakeProbe, kind: str, roles: bool
    ) -> None:
        self.engine = lock_timeout_engine(engine)
        self.pid: int = 0
        self.started = threading.Event()
        self.outcome: list[Any] = []
        self.key = uuid.uuid4()
        roles_set = frozenset({"nanobim-org-admin"}) if roles else frozenset()
        self._caller = Principal(ISSUER, sub, None, NOW, realm_roles=roles_set)
        with SqlUnitOfWork(engine, CIPHER) as uow:
            record = uow.scopes.resolve_user(ISSUER, sub)
            assert record is not None
            self._user = record
        self._args = (sid, body(sid, kind=kind), probe)
        self.thread = threading.Thread(target=self._run)

    def _run(self) -> None:
        uow = SqlUnitOfWork(self.engine, CIPHER)
        sid, payload, probe = self._args

        def execute() -> StoredResponse:
            self.pid = uow.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            self.started.set()
            return StoredResponse(
                200,
                connection_tests.test_connection(
                    uow,
                    self._user,
                    self._caller,
                    sid,
                    payload,
                    probe,
                    lambda: NOW,
                    uuid.uuid4(),
                ),
            )

        try:
            stored = run_idempotent(
                uow,
                IdempotencyScope(
                    str(self._user.tenant_id),
                    str(self._user.user_id),
                    "testConnection",
                    {"scopeId": str(sid)},
                ),
                self.key,
                payload,
                execute,
            )
            self.outcome.append(stored.body)
        except AppError as err:
            self.outcome.append(err)
        finally:
            self.started.set()

    def start(self) -> None:
        self.thread.start()
        assert self.started.wait(DEADLINE)

    def finish(self) -> Any:
        self.thread.join(DEADLINE)
        assert not self.thread.is_alive()
        self.engine.dispose()
        return self.outcome[0]


def wait_blocked_by(engine: Engine, holder_pid: int, blocked_pid: int | None = None) -> list[int]:
    """Poll from an autocommit observer until a backend is blocked by ``holder_pid``."""
    query = "SELECT pid FROM pg_stat_activity WHERE :h = ANY(pg_blocking_pids(pid))"
    deadline = time.monotonic() + DEADLINE
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as observer:
        while time.monotonic() < deadline:
            pids = [r.pid for r in observer.execute(text(query), {"h": holder_pid})]
            if pids and (blocked_pid is None or blocked_pid in pids):
                return pids
    raise AssertionError("no backend became blocked by the holder")


def blocked_run(
    engine: Engine,
    probe: FakeProbe,
    sub: str,
    sid: uuid.UUID,
    kind: str,
    holder_sql: str,
    params: dict[str, Any],
    commit: bool,
    roles: bool = False,
) -> Any:
    """B takes a conflicting lock and holds it; the test must block on B, then B ends."""
    tester = ConnectionRunner(engine, sub, sid, probe, kind, roles)
    with engine.connect() as holder:
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        holder.execute(text(holder_sql), params)
        try:
            tester.start()
            assert wait_blocked_by(engine, holder_pid, tester.pid) == [tester.pid]
        finally:
            holder.commit() if commit else holder.rollback()
    outcome = tester.finish()
    with engine.connect() as observer:
        records = observer.execute(
            text(
                "SELECT status_code, response_body FROM idempotency_records "
                "WHERE operation_id = 'testConnection' AND idem_key = :key"
            ),
            {"key": tester.key},
        ).all()
    if isinstance(outcome, AppError):
        assert records == []  # The reservation must roll back with the rejected execution.
    else:
        assert len(records) == 1
        assert records[0].status_code == 200 and records[0].response_body == outcome
    return outcome


def project_member(engine: Engine) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = make_project(engine, t, "P1")
    member(engine, t, pid, uid, "PROJECT_MANAGER")
    with engine.connect() as conn:
        sid: uuid.UUID = conn.execute(
            text("SELECT id FROM settings_scopes WHERE kind = 'PROJECT' AND owner_id = :p"),
            {"p": pid},
        ).scalar_one()
    return pid, sid, uid, sub


def test_membership_revoked_while_waiting_is_404(db_engine: Engine, probe: FakeProbe) -> None:
    pid, sid, uid, sub = project_member(db_engine)
    out = blocked_run(
        db_engine,
        probe,
        sub,
        sid,
        "MCP",
        "UPDATE project_memberships SET active = false WHERE project_id = :p AND user_id = :u",
        {"p": pid, "u": uid},
        commit=True,
    )
    assert isinstance(out, AppError) and out.status == 404
    assert probe.calls == [] and audits(db_engine, sid) == []


def test_membership_rollback_control_is_200(db_engine: Engine, probe: FakeProbe) -> None:
    pid, sid, uid, sub = project_member(db_engine)
    out = blocked_run(
        db_engine,
        probe,
        sub,
        sid,
        "MCP",
        "UPDATE project_memberships SET active = false WHERE project_id = :p AND user_id = :u",
        {"p": pid, "u": uid},
        commit=False,
    )
    assert out["state"] == "CAPABILITY_NOT_ENABLED"
    assert len(audits(db_engine, sid)) == 1


def test_caller_deactivated_while_waiting_is_404(db_engine: Engine, probe: FakeProbe) -> None:
    _, sid, sub = setup(db_engine)
    out = blocked_run(
        db_engine,
        probe,
        sub,
        sid,
        "PROVIDER",
        "UPDATE users SET active = false WHERE oidc_subject = :s",
        {"s": sub},
        commit=True,
        roles=True,
    )
    assert isinstance(out, AppError) and out.status == 404
    assert probe.calls == [] and audits(db_engine, sid) == []


def test_project_archived_while_waiting_is_409(db_engine: Engine, probe: FakeProbe) -> None:
    pid, sid, _, sub = project_member(db_engine)
    out = blocked_run(
        db_engine,
        probe,
        sub,
        sid,
        "MCP",
        "UPDATE projects SET archived_at = now() WHERE id = :p",
        {"p": pid},
        commit=True,
    )
    assert isinstance(out, AppError) and out.status == 409
    assert out.code == "PROJECT_ARCHIVED"
    assert probe.calls == [] and audits(db_engine, sid) == []


def test_failures_never_probe(client: TestClient, db_engine: Engine, probe: FakeProbe) -> None:
    t, sid, sub = setup(db_engine)
    cases: list[tuple[Any, int, str | None, dict[str, Any] | None]] = [
        (body(sid, configHash="a" * 64), 409, "CONFIG_HASH_MISMATCH", ADMIN),
        (body(sid, profileId=str(uuid.uuid4())), 422, "PROFILE_NOT_FOUND", ADMIN),
        (body(sid), 403, None, None),
        (body(sid, syntheticOnly="OPTIONAL"), 400, "VALIDATION_FAILED", ADMIN),
        ({"kind": "PROVIDER"}, 400, "VALIDATION_FAILED", ADMIN),
    ]
    for payload, status, code, claims in cases:
        resp = post(client, sub, sid, payload, claims=claims)
        assert resp.status_code == status, resp.text
        if code:
            assert resp.json()["code"] == code
    assert not resp.json().get("retryable", False)
    stale = post(client, sub, sid, body(sid, configHash="a" * 64))
    assert stale.json()["retryable"] is False
    # other tenant's scope and unknown scope
    other_tenant = tenant(db_engine)
    foreign = scope(db_engine, other_tenant, "TENANT", other_tenant, VALUES)
    other = post(client, sub, foreign, body(foreign))
    assert other.status_code == 404
    # USER and PROJECT scopes with kind PROVIDER
    uid, usub = user(db_engine, t)
    user_scope = scope(db_engine, t, "USER", uid)
    resp = post(client, usub, user_scope, body(user_scope, {}), claims=None)
    assert resp.status_code == 422 and resp.json()["code"] == "PROFILE_NOT_FOUND"
    pid = make_project(db_engine, t, "P1")
    psid = scope(db_engine, t, "PROJECT", pid)
    member(db_engine, t, pid, uid, "PROJECT_MANAGER")
    resp = post(client, usub, psid, body(psid, {}), claims=None)
    assert resp.status_code == 422, resp.text
    assert probe.calls == []
    assert audits(db_engine, sid) == []


def test_missing_idempotency_key(client: TestClient, db_engine: Engine) -> None:
    _, sid, sub = setup(db_engine)
    resp = post(client, sub, sid, body(sid), key=False)
    assert resp.status_code == 400


@pytest.mark.parametrize(
    "values",
    [
        {"provider.model.default": "m"},
        {"provider.kind": "anthropic"},
        {"provider.kind": "openai_compatible", "provider.model.default": "m"},
    ],
)
def test_not_configured(
    client: TestClient, db_engine: Engine, probe: FakeProbe, values: dict[str, object]
) -> None:
    _, sid, sub = setup(db_engine, values)
    resp = post(client, sub, sid, body(sid, values))
    assert resp.status_code == 200
    assert resp.json()["error"]["code"] == "PROVIDER_NOT_CONFIGURED"
    assert resp.json()["state"] == "FAILED" and resp.json()["error"]["retryable"] is False
    assert probe.calls == []


def test_no_matching_ref(client: TestClient, db_engine: Engine, probe: FakeProbe) -> None:
    _, sid, sub = setup(db_engine, refs=("openai",))
    resp = post(client, sub, sid, body(sid))
    assert resp.json()["error"]["code"] == "PROVIDER_NOT_CONFIGURED"
    assert probe.calls == []


def test_ambiguous_refs(client: TestClient, db_engine: Engine, probe: FakeProbe) -> None:
    _, sid, sub = setup(db_engine, refs=("anthropic", "anthropic"))
    resp = post(client, sub, sid, body(sid))
    assert resp.json()["error"]["code"] == "PROVIDER_CREDENTIAL_AMBIGUOUS"
    assert probe.calls == []


def test_no_cipher_is_503(env: dict[str, str], db_engine: Engine, probe: FakeProbe) -> None:
    _, sid, sub = setup(db_engine)
    nocipher = make_client(env, db_engine, probe, kek=False)
    resp = post(nocipher, sub, sid, body(sid))
    assert resp.status_code == 503 and resp.json()["code"] == "DEPENDENCY_UNAVAILABLE"
    assert probe.calls == [] and audits(db_engine, sid) == []


def test_not_configured_is_answered_without_cipher(
    env: dict[str, str], db_engine: Engine, probe: FakeProbe
) -> None:
    values = {"provider.kind": "anthropic"}
    _, sid, sub = setup(db_engine, values)
    resp = post(make_client(env, db_engine, probe, kek=False), sub, sid, body(sid, values))
    assert resp.status_code == 200 and resp.json()["error"]["code"] == "PROVIDER_NOT_CONFIGURED"


def test_replay_returns_stored_result(
    client: TestClient, db_engine: Engine, probe: FakeProbe
) -> None:
    _, sid, sub = setup(db_engine)
    key = uuid.uuid4()
    first = post(client, sub, sid, body(sid), key=key)
    replay = post(client, sub, sid, body(sid), key=key)
    assert replay.status_code == 200 and replay.json() == first.json()
    assert len(probe.calls) == 1 and len(audits(db_engine, sid)) == 1
    other = post(client, sub, sid, body(sid, kind="MCP"), key=key)
    assert other.status_code == 409 and other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_probe_exception_never_leaks_key(
    client: TestClient,
    db_engine: Engine,
    probe: FakeProbe,
    caplog: pytest.LogCaptureFixture,
) -> None:
    _, sid, sub = setup(db_engine)
    probe.outcome = RuntimeError(f"boom {KEY}")
    with caplog.at_level(logging.DEBUG):
        resp = post(client, sub, sid, body(sid))
    assert resp.status_code == 200
    assert resp.json()["error"]["code"] == "PROVIDER_UNREACHABLE"
    assert KEY not in resp.text and KEY not in caplog.text
    assert KEY not in audits(db_engine, sid)[0]


def test_save_waits_for_test_and_late_test_sees_new_hash(
    env: dict[str, str], db_engine: Engine, probe: FakeProbe
) -> None:
    t, sid, sub = setup(db_engine)
    release = threading.Event()
    entered = threading.Event()

    def hold() -> None:
        entered.set()
        release.wait(DEADLINE)

    probe.hook = hold
    tester = ConnectionRunner(db_engine, sub, sid, probe, "PROVIDER", roles=True)
    saver_engine = lock_timeout_engine(db_engine)
    saver_client = make_client(env, saver_engine, probe)
    saved: list[Response] = []

    def run_save() -> None:
        saved.append(
            save(
                saver_client,
                sub,
                sid,
                "TENANT",
                [{"key": "provider.model.default", "value": "claude-y"}],
                revision=2,
                claims=ADMIN,
            )
        )

    saver = threading.Thread(target=run_save)
    tester.start()
    try:
        saver.start()
        assert entered.wait(DEADLINE)
        # The test holds the scope FOR SHARE inside its probe; the save must queue behind it.
        assert wait_blocked_by(db_engine, tester.pid) is not None
    finally:
        release.set()
    result = tester.finish()
    saver.join(DEADLINE)
    assert not saver.is_alive()
    saver_engine.dispose()
    assert result["testedConfigHash"] == chash(VALUES)
    assert saved[0].status_code == 200, saved[0].text
    late = post(make_client(env, db_engine, probe), sub, sid, body(sid))
    assert late.status_code == 409 and late.json()["code"] == "CONFIG_HASH_MISMATCH"
    assert count(db_engine, "SELECT count(*) FROM provider_credentials WHERE tenant_id = :t", t=t)


def test_uppercase_profile_id_is_the_same_scope(
    client: TestClient, db_engine: Engine, probe: FakeProbe
) -> None:
    _, sid, sub = setup(db_engine)
    resp = post(client, sub, sid, body(sid, profileId=str(sid).upper()))
    assert resp.status_code == 200, resp.text
    assert resp.json()["state"] == "READY"
    other = post(client, sub, sid, body(sid, profileId=str(uuid.uuid4())))
    assert other.status_code == 422 and other.json()["code"] == "PROFILE_NOT_FOUND"
    assert len(probe.calls) == 1


def test_profile_refresh_runs_before_the_transaction_locks(
    env: dict[str, str], db_engine: Engine, probe: FakeProbe
) -> None:
    pid, sid, uid, sub = project_member(db_engine)
    request_engine = lock_timeout_engine(db_engine)
    client = make_client(env, request_engine, probe)
    result: list[Response] = []
    claims = {**ADMIN, "name": "Fresh Name", "email": "fresh@example.com"}

    def run() -> None:
        result.append(post(client, sub, sid, body(sid, kind="MCP"), claims=claims))

    thread = threading.Thread(target=run)
    with db_engine.connect() as holder:
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        holder.execute(text("SELECT id FROM projects WHERE id = :p FOR UPDATE"), {"p": pid})
        try:
            thread.start()
            blocked = wait_blocked_by(db_engine, holder_pid)
            assert len(blocked) == 1
            with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as obs:
                held: int = obs.execute(
                    text(
                        "SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation "
                        "WHERE l.pid = :p AND c.relname = 'users' AND l.granted "
                        "AND l.mode IN ('RowExclusiveLock', 'RowShareLock')"
                    ),
                    {"p": blocked[0]},
                ).scalar_one()
            assert held == 0
        finally:
            holder.commit()
    thread.join(DEADLINE)
    assert not thread.is_alive()
    request_engine.dispose()
    assert result and result[0].status_code == 200, result[0].text if result else "no response"
    with db_engine.connect() as conn:
        row = conn.execute(
            text("SELECT display_name, email FROM users WHERE id = :u"), {"u": uid}
        ).one()
    assert (row.display_name, row.email) == ("Fresh Name", "fresh@example.com")

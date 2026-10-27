"""testConnection through a real PostgreSQL with a fake ProviderProbe."""

from __future__ import annotations

import base64
import logging
import threading
import uuid
from collections.abc import Callable, Mapping
from typing import Any

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app import connection_tests
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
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
    check(client, resp, "testConnection")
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
    check(client, resp, "testConnection")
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
    check(client, resp, "testConnection")
    assert resp.json()["state"] == "CAPABILITY_NOT_ENABLED" and resp.json()["capabilities"] == []
    assert resp.json()["testedConfigHash"] == "0" * 64
    assert probe.calls == []
    assert len(audits(db_engine, sid)) == 1


@pytest.mark.parametrize("kind", ["PROVIDER", "MCP"])
def test_caller_deactivated_while_waiting_is_404(
    db_engine: Engine, probe: FakeProbe, kind: str
) -> None:
    _, sid, sub = setup(db_engine)
    caller = Principal(ISSUER, sub, None, NOW, realm_roles=frozenset({"nanobim-org-admin"}))
    outcome: list[int] = []

    def run() -> None:
        try:
            with SqlUnitOfWork(db_engine, CIPHER) as uow:
                connection_tests.test_connection(
                    uow, caller, sid, body(sid, kind=kind), probe, lambda: NOW, uuid.uuid4()
                )
            outcome.append(200)
        except AppError as err:
            outcome.append(err.status)

    tester = threading.Thread(target=run)
    with db_engine.connect() as holder:
        holder.execute(text("UPDATE users SET active = false WHERE oidc_subject = :s"), {"s": sub})
        tester.start()
        with db_engine.connect() as watcher:
            waiting = 0
            for _ in range(500):
                waiting = watcher.execute(
                    text("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock'")
                ).scalar_one()
                if waiting:
                    break
                tester.join(0.01)
            assert waiting
        holder.commit()
    tester.join(10)
    assert outcome == [404]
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
        check(client, resp, "testConnection")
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
    check(client, other, "testConnection")
    assert other.status_code == 404
    # USER and PROJECT scopes with kind PROVIDER
    uid, usub = user(db_engine, t)
    user_scope = scope(db_engine, t, "USER", uid)
    resp = post(client, usub, user_scope, body(user_scope, {}), claims=None)
    check(client, resp, "testConnection")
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
    check(client, resp, "testConnection")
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
    check(client, resp, "testConnection")
    assert resp.json()["error"]["code"] == "PROVIDER_CREDENTIAL_AMBIGUOUS"
    assert probe.calls == []


def test_no_cipher_is_503(env: dict[str, str], db_engine: Engine, probe: FakeProbe) -> None:
    _, sid, sub = setup(db_engine)
    nocipher = make_client(env, db_engine, probe, kek=False)
    resp = post(nocipher, sub, sid, body(sid))
    check(nocipher, resp, "testConnection")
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
    client: TestClient, db_engine: Engine, probe: FakeProbe
) -> None:
    t, sid, sub = setup(db_engine)
    release = threading.Event()
    entered = threading.Event()

    def hold() -> None:
        entered.set()
        release.wait(10)

    probe.hook = hold
    results: dict[str, Response] = {}

    def run_test() -> None:
        results["test"] = post(client, sub, sid, body(sid))

    def run_save() -> None:
        results["save"] = save(
            client,
            sub,
            sid,
            "TENANT",
            [{"key": "provider.model.default", "value": "claude-y"}],
            revision=2,
            claims=ADMIN,
        )

    tester = threading.Thread(target=run_test)
    tester.start()
    assert entered.wait(10)
    saver = threading.Thread(target=run_save)
    saver.start()
    saver.join(0.5)
    assert saver.is_alive()  # blocked behind the test's scope lock
    release.set()
    tester.join()
    saver.join()
    assert results["test"].status_code == 200
    assert results["test"].json()["testedConfigHash"] == chash(VALUES)
    assert results["save"].status_code == 200, results["save"].text
    late = post(client, sub, sid, body(sid))
    assert late.status_code == 409 and late.json()["code"] == "CONFIG_HASH_MISMATCH"
    assert count(db_engine, "SELECT count(*) FROM provider_credentials WHERE tenant_id = :t", t=t)

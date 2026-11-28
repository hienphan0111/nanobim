"""startCheck on real PostgreSQL: acceptance, validation order, authorization, replay."""

from __future__ import annotations

import copy
import uuid
from collections.abc import Sequence
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.domain import capabilities as caps
from tests.test_authorization import member, project, token, user
from tests.test_model_snapshots_create import World as SnapWorld
from tests.test_model_snapshots_create import client as client
from tests.test_model_snapshots_create import conforms, count
from tests.test_model_snapshots_create import post as post_snapshot

BASELINE = "00000000-0000-4000-8000-0000000005a0"


class World(SnapWorld):
    def snapshot(
        self, client: TestClient, pid: uuid.UUID | None = None, seal: str | None = "COMPLETE"
    ) -> dict[str, Any]:
        target = pid or self.pid
        binding = self.binding_with_key(target)
        resp = post_snapshot(client, target, self.sub, self.snap_body(binding))
        assert resp.status_code == 201, resp.text
        snap: dict[str, Any] = resp.json()
        if seal is not None:
            with self.engine.begin() as conn:
                conn.execute(
                    text(
                        "UPDATE model_snapshots SET state = :s, content_sha256 = :h, "
                        "completed_at = now() WHERE id = :i"
                    ),
                    {"s": seal, "h": "a" * 64, "i": snap["id"]},
                )
        return snap

    def check_body(self, snap: dict[str, Any], **extra: Any) -> dict[str, Any]:
        return {
            "kind": "MODEL",
            "snapshotId": snap["id"],
            "scope": snap["scope"],
            "rulesetVersionId": BASELINE,
            **extra,
        }


def start(
    client: TestClient, pid: uuid.UUID, sub: str, payload: Any, key: str | None = None
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/projects/{pid}/checks",
        json=payload,
        headers={**token(sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def jobs_of(engine: Engine, pid: uuid.UUID) -> int:
    return count(
        engine, "SELECT count(*) FROM jobs WHERE kind = 'check.run' AND project_id = :p", p=pid
    )


def runs(engine: Engine) -> int:
    return count(engine, "SELECT count(*) FROM check_runs")


def assert_422(resp: httpx.Response, path: str) -> None:
    assert resp.status_code == 422, resp.text
    err = resp.json()
    assert err["code"] == "VALIDATION_FAILED"
    assert [f["path"] for f in err["fieldErrors"]] == [path]


@pytest.mark.parametrize("seal", ["COMPLETE", "PARTIAL"])
def test_start_accepts_job_and_run(client: TestClient, db_engine: Engine, seal: str) -> None:
    w = World(db_engine)
    snap = w.snapshot(client, seal=seal)
    resp = start(client, w.pid, w.sub, w.check_body(snap))
    assert resp.status_code == 202, resp.text
    conforms(client, "startCheck", resp)
    job = resp.json()
    assert job["state"] == "QUEUED"
    assert resp.headers["Location"] == f"/v2/projects/{w.pid}/jobs/{job['jobId']}"
    with db_engine.begin() as conn:
        jobs = conn.execute(
            text("SELECT id, max_attempts FROM jobs WHERE kind = 'check.run' AND project_id = :p"),
            {"p": w.pid},
        ).all()
        run = conn.execute(
            text(
                "SELECT id, snapshot_id, ruleset_version_id, scope_hash, coverage, "
                "rule_summaries, finding_count, completed_at, created_by FROM check_runs"
            )
        ).one()
        audit: Sequence[str] = (
            conn.execute(
                text(
                    "SELECT reason FROM audit_records "
                    "WHERE action = 'check_run.started' AND reason LIKE :r"
                ),
                {"r": f"snapshotId={snap['id']}%"},
            )
            .scalars()
            .all()
        )
        audit_reasons: list[str] = [str(a) for a in audit]
        payload: dict[str, Any] = conn.execute(
            text(
                "SELECT payload FROM outbox WHERE topic = 'job.accepted' AND payload->>'jobId' = :j"
            ),
            {"j": job["jobId"]},
        ).scalar_one()
    assert [(str(j.id), j.max_attempts) for j in jobs] == [(job["jobId"], 3)]
    assert str(run.id) == job["jobId"] and str(run.snapshot_id) == snap["id"]
    assert str(run.ruleset_version_id) == BASELINE and run.scope_hash == snap["scopeHash"]
    assert run.coverage is None and run.rule_summaries is None
    assert run.finding_count is None and run.completed_at is None
    assert str(run.created_by) == str(w.uid)
    assert payload["payload"] == {"runId": job["jobId"]}
    assert len(audit_reasons) == 1
    assert "ref-a" not in audit_reasons[0] and "builtin:ALL_MODEL_MARK" not in audit_reasons[0]


def test_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    payload = w.check_body(w.snapshot(client))
    key = str(uuid.uuid4())
    first = start(client, w.pid, w.sub, payload, key)
    again = start(client, w.pid, w.sub, payload, key)
    assert first.status_code == again.status_code == 202
    assert again.json() == first.json()
    assert runs(db_engine) == 1
    assert jobs_of(db_engine, w.pid) == 1
    changed = copy.deepcopy(payload)
    changed["scope"]["includeLinks"] = True
    conflict = start(client, w.pid, w.sub, changed, key)
    assert (conflict.status_code, conflict.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")
    assert runs(db_engine) == 1


def test_document_kind_and_unsupported_fields(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    snap = w.snapshot(client)
    body = w.check_body(snap)
    assert_422(start(client, w.pid, w.sub, {**body, "kind": "DOCUMENT"}), "/body/kind")
    for name in ("documentRevisionId", "basisVersionId"):
        extra = {**body, name: str(uuid.uuid4())}
        assert_422(start(client, w.pid, w.sub, extra), f"/body/{name}")
    missing = {k: v for k, v in body.items() if k != "snapshotId"}
    assert_422(start(client, w.pid, w.sub, missing), "/body/snapshotId")
    assert runs(db_engine) == 0


def test_unknown_and_foreign_snapshot(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    other = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other, w.uid, "PROJECT_MANAGER")
    foreign = w.snapshot(client, pid=other)
    own = w.snapshot(client)
    assert_422(start(client, w.pid, w.sub, w.check_body(foreign)), "/body/snapshotId")
    unknown = {**w.check_body(own), "snapshotId": str(uuid.uuid4())}
    assert_422(start(client, w.pid, w.sub, unknown), "/body/snapshotId")
    assert runs(db_engine) == 0


def test_receiving_snapshot_is_stale(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    snap = w.snapshot(client, seal=None)
    resp = start(client, w.pid, w.sub, w.check_body(snap))
    assert (resp.status_code, resp.json()["code"]) == (409, "CHECK_SNAPSHOT_STALE")
    assert runs(db_engine) == 0
    assert jobs_of(db_engine, w.pid) == 0


def test_wrong_scope_hash_and_unknown_ruleset(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    snap = w.snapshot(client)
    body = w.check_body(snap)
    bad_scope = {**body, "scope": {**body["scope"], "scopeHash": "0" * 64}}
    assert_422(start(client, w.pid, w.sub, bad_scope), "/body/scope/scopeHash")
    unknown = {**body, "rulesetVersionId": str(uuid.uuid4())}
    assert_422(start(client, w.pid, w.sub, unknown), "/body/rulesetVersionId")
    assert runs(db_engine) == 0


def test_authorization_and_archive(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    w = World(db_engine)
    body = w.check_body(w.snapshot(client))
    _, stranger = user(db_engine, w.tenant)
    assert start(client, w.pid, stranger, body).status_code == 404
    uid, sub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.pid, uid, "VIEWER")
    assert start(client, w.pid, sub, body).status_code == 202  # viewer holds model.read
    monkeypatch.setattr(
        caps,
        "ROLE_CAPABILITIES",
        {**caps.ROLE_CAPABILITIES, "VIEWER": frozenset({caps.PROJECT_READ})},
    )
    assert start(client, w.pid, sub, body).status_code == 403
    monkeypatch.undo()
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": w.pid})
    resp = start(client, w.pid, w.sub, body)
    assert (resp.status_code, resp.json()["code"]) == (409, "PROJECT_ARCHIVED")
    assert runs(db_engine) == 1


def test_missing_idempotency_key(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    resp = client.post(
        f"/v2/projects/{w.pid}/checks",
        json=w.check_body(w.snapshot(client)),
        headers=token(w.sub),
    )
    assert resp.status_code == 400 and resp.json()["code"] == "VALIDATION_FAILED"
    assert runs(db_engine) == 0

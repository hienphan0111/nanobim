"""getIssueFindingStatus on real PostgreSQL: rescans compared by fingerprint (#584)."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, event, text

from nanobim_backend.app.jobs import accept_job
from nanobim_backend.app.ports import CheckFindingRow, CheckRunRow, JsonValue, ModelSnapshotRow
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import NOW, token, user
from tests.test_check_runs_repo import SPEC as CHECK_SPEC
from tests.test_issues_create import Model, finding_body, make_finding, post
from tests.test_model_snapshots_create import client as client
from tests.test_model_snapshots_create import conforms

FP = "e" * 64
COMPLETED = datetime(2026, 11, 30, 9, 0, tzinfo=UTC)


class Rescan:
    def __init__(self, engine: Engine, m: Model) -> None:
        self.engine, self.m = engine, m
        self.rule_version_id = uuid.uuid4()
        self.fid, self.snap = make_finding(m, fingerprint=FP)
        self.origin_run = self._origin_run()
        # make_finding stores the finding with a random rule version; align the summaries to it.
        with SqlUnitOfWork(engine) as uow:
            ctx = uow.check_runs.get_finding_by_id(m.w.tenant, m.pid, self.fid)
        assert ctx is not None
        self.rule_version_id = ctx.finding.rule_version_id

    def _origin_run(self) -> uuid.UUID:
        with self.engine.begin() as conn:
            return conn.execute(
                text("SELECT run_id FROM check_findings WHERE id = :i"), {"i": self.fid}
            ).scalar_one()

    def snapshot_of(self, binding: uuid.UUID) -> uuid.UUID:
        sid = uuid.uuid4()
        with SqlUnitOfWork(self.engine) as uow:
            uow.model_snapshots.insert(
                ModelSnapshotRow(
                    id=sid,
                    tenant_id=self.m.w.tenant,
                    project_id=self.m.pid,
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
                    created_by=self.m.w.uid,
                )
            )
        return sid

    def run(
        self,
        state: str = "SUCCEEDED",
        *,
        status: str | None = "FAIL",
        scope_hash: str = "a" * 64,
        rule_id: str = "mark-bat-buoc",
        rule_version_id: uuid.UUID | None = None,
        snapshot: uuid.UUID | None = None,
        minutes: int = 10,
    ) -> uuid.UUID:
        """A rescan created ``minutes`` after the origin run; ``status`` None omits the row."""
        w = self.m.w
        job = accept_job(
            SqlUnitOfWork(self.engine), w.tenant, self.m.pid, w.uid, CHECK_SPEC, uuid.uuid4()
        )
        done = state in ("SUCCEEDED", "PARTIAL")
        summaries: list[JsonValue] = [
            {
                "ruleVersionId": str(rule_version_id or self.rule_version_id),
                "ruleId": rule_id,
                "title": "Mark",
                "severity": "HIGH",
                "pass": 0,
                "fail": 1,
                "notApplicable": 0,
                "notEvaluated": 0,
            }
        ]
        with SqlUnitOfWork(self.engine) as uow:
            uow.check_runs.insert_run(
                CheckRunRow(
                    tenant_id=w.tenant,
                    project_id=self.m.pid,
                    id=job,
                    snapshot_id=snapshot or self.snap,
                    ruleset_version_id=uuid.UUID("00000000-0000-4000-8000-0000000005a0"),
                    scope_hash=scope_hash,
                    coverage=None,
                    rule_summaries=None,
                    finding_count=None,
                    created_at=NOW + timedelta(minutes=minutes),
                    created_by=w.uid,
                    completed_at=None,
                )
            )
            if done:
                uow.check_runs.set_results(
                    w.tenant,
                    self.m.pid,
                    job,
                    {},
                    summaries,
                    1,
                    COMPLETED,
                )
            if status is not None:
                uow.check_runs.insert_findings_bulk(
                    [
                        CheckFindingRow(
                            tenant_id=w.tenant,
                            project_id=self.m.pid,
                            run_id=job,
                            ordinal=1,
                            id=uuid.uuid4(),
                            rule_version_id=rule_version_id or self.rule_version_id,
                            rule_id=rule_id,
                            rule_version=1,
                            status=status,
                            severity="HIGH",
                            element_unique_id="el-1",
                            document_key="K1",
                            actual="old" if status == "FAIL" else None,
                            expected="REQUIRED",
                            reason=None if status == "FAIL" else "PARAMETER_ABSENT",
                            related_unique_ids=[],
                            fingerprint=FP,
                        )
                    ]
                )
        with self.engine.begin() as conn:
            conn.execute(text("UPDATE jobs SET state = :s WHERE id = :i"), {"s": state, "i": job})
        return job

    def issue(self, client: TestClient) -> str:
        resp = post(client, self.m.pid, self.m.sub, finding_body(self.m, self.fid, self.snap))
        assert resp.status_code == 201, resp.text
        return str(resp.json()["id"])

    def finding_of(self, run: uuid.UUID) -> uuid.UUID:
        with self.engine.begin() as conn:
            return conn.execute(
                text("SELECT id FROM check_findings WHERE run_id = :r"), {"r": run}
            ).scalar_one()


def status(client: TestClient, r: Rescan, issue: str, sub: str | None = None) -> httpx.Response:
    resp: httpx.Response = client.get(
        f"/v2/projects/{r.m.pid}/issues/{issue}/finding-status", headers=token(sub or r.m.sub)
    )
    return resp


def latest(client: TestClient, r: Rescan, issue: str) -> Any:
    resp = status(client, r, issue)
    assert resp.status_code == 200, resp.text
    conforms(client, "getIssueFindingStatus", resp)
    return resp.json()["latest"]


def test_still_failing_reports_new_finding_and_origin_fields(
    client: TestClient, db_engine: Engine
) -> None:
    r = Rescan(db_engine, Model(db_engine))
    issue = r.issue(client)
    rescan = r.run()
    resp = status(client, r, issue)
    conforms(client, "getIssueFindingStatus", resp)
    body = resp.json()
    assert body["issueId"] == issue and body["findingId"] == str(r.fid)
    assert body["originRunId"] == str(r.origin_run)
    assert (body["ruleId"], body["ruleVersion"], body["elementUniqueId"]) == (
        "mark-bat-buoc",
        1,
        "el-1",
    )
    assert body["latest"] == {
        "runId": str(rescan),
        "state": "SUCCEEDED",
        "completedAt": "2026-11-30T09:00:00.000000Z",
        "result": "STILL_FAILING",
        "findingId": str(r.finding_of(rescan)),
        "actual": "old",
        "expected": "REQUIRED",
    }


def test_full_rescan_without_fingerprint_is_not_found(
    client: TestClient, db_engine: Engine
) -> None:
    r = Rescan(db_engine, Model(db_engine))
    issue = r.issue(client)
    r.run(status=None)
    assert latest(client, r, issue)["result"] == "NOT_FOUND"


def test_partial_rescan_is_not_evaluated_and_changes_nothing(
    client: TestClient, db_engine: Engine
) -> None:
    r = Rescan(db_engine, Model(db_engine))
    issue = r.issue(client)
    r.run("PARTIAL", status=None)

    def snapshot() -> tuple[Any, ...]:
        with db_engine.begin() as conn:
            row = conn.execute(
                text("SELECT status, revision FROM issues WHERE id = :i"), {"i": issue}
            ).one()
            counts: list[int] = [
                conn.execute(text(f"SELECT count(*) FROM {t}")).scalar_one()
                for t in ("events", "audit_records")
            ]
        return (*row, *counts)

    before = snapshot()
    assert latest(client, r, issue)["result"] == "NOT_EVALUATED"
    assert snapshot() == before


def test_different_scope_or_rule_version_is_not_evaluated(
    client: TestClient, db_engine: Engine
) -> None:
    r = Rescan(db_engine, Model(db_engine))
    issue = r.issue(client)
    r.run(status=None, scope_hash="b" * 64)
    assert latest(client, r, issue)["result"] == "NOT_EVALUATED"
    r.run(status=None, rule_version_id=uuid.uuid4(), minutes=20)
    assert latest(client, r, issue)["result"] == "NOT_EVALUATED"
    r.run(status=None, rule_id="other-rule", minutes=30)
    assert latest(client, r, issue)["result"] == "NOT_EVALUATED"
    r.run(status=None, minutes=40)
    assert latest(client, r, issue)["result"] == "NOT_FOUND"


def test_fingerprint_present_as_not_evaluated(client: TestClient, db_engine: Engine) -> None:
    r = Rescan(db_engine, Model(db_engine))
    issue = r.issue(client)
    r.run(status="NOT_EVALUATED")
    got = latest(client, r, issue)
    assert got["result"] == "NOT_EVALUATED" and "findingId" not in got


@pytest.mark.parametrize(
    "case", ["none", "failed", "cancelled", "queued", "other-binding", "older"]
)
def test_no_qualifying_run_is_null(client: TestClient, db_engine: Engine, case: str) -> None:
    r = Rescan(db_engine, Model(db_engine))
    issue = r.issue(client)
    if case in ("failed", "cancelled", "queued"):
        r.run(case.upper(), status=None)
    elif case == "other-binding":
        r.run(snapshot=r.snapshot_of(r.m.w.binding()))
    elif case == "older":
        r.run(minutes=-5)  # created before the origin run
    assert latest(client, r, issue) is None


def test_newest_qualifying_run_wins_and_ties_break_by_id(
    client: TestClient, db_engine: Engine
) -> None:
    r = Rescan(db_engine, Model(db_engine))
    issue = r.issue(client)
    first, second = r.run(minutes=10), r.run(status=None, minutes=10)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE check_runs SET created_at = created_at"))
    expected = max(first, second)
    assert latest(client, r, issue)["runId"] == str(expected)
    newest = r.run("PARTIAL", status=None, minutes=30)
    assert latest(client, r, issue)["runId"] == str(newest)


def test_issue_without_finding_or_foreign_is_404(client: TestClient, db_engine: Engine) -> None:
    r = Rescan(db_engine, Model(db_engine))
    issue = r.issue(client)
    plain = post(client, r.m.pid, r.m.sub, r.m.body(r.m.viewpoint()))
    assert plain.status_code == 201, plain.text
    for target in (plain.json()["id"], str(uuid.uuid4())):
        resp = status(client, r, target)
        assert resp.status_code == 404 and resp.json()["code"] == "NOT_FOUND"
    other = r.m.other_project()
    resp = client.get(f"/v2/projects/{other}/issues/{issue}/finding-status", headers=token(r.m.sub))
    assert resp.status_code == 404
    _, stranger = user(db_engine, r.m.w.tenant)
    outsider = status(client, r, issue, sub=stranger)
    getissue = client.get(f"/v2/projects/{r.m.pid}/issues/{issue}", headers=token(stranger))
    assert outsider.status_code == getissue.status_code in (403, 404)


def test_each_repo_query_is_one_statement(client: TestClient, db_engine: Engine) -> None:
    r = Rescan(db_engine, Model(db_engine))
    r.run()
    statements: list[str] = []

    def record(*args: Any) -> None:
        statements.append(str(args[2]))

    event.listen(db_engine, "before_cursor_execute", record)
    try:
        with SqlUnitOfWork(db_engine) as uow:
            run = uow.check_runs.latest_terminal_run(
                r.m.w.tenant, r.m.pid, r.m.binding, (NOW, uuid.UUID(int=0))
            )
            assert run is not None
            n = len(statements)
            uow.check_runs.get_finding_by_fingerprint(r.m.w.tenant, r.m.pid, run.run.id, FP)
    finally:
        event.remove(db_engine, "before_cursor_execute", record)
    assert [s for s in statements[:n] if "check_runs" in s].__len__() == 1
    assert [s for s in statements[n:] if "check_findings" in s].__len__() == 1

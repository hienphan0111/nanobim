"""exportIssues on real PostgreSQL."""

from __future__ import annotations

import csv
import io
import uuid
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token, user
from tests.test_issues_read import seed, setup


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def export(client: TestClient, pid: uuid.UUID, sub: str, **params: str) -> httpx.Response:
    resp: httpx.Response = client.get(
        f"/v2/projects/{pid}/issues/export", params=params, headers=token(sub)
    )
    return resp


def rows(resp: httpx.Response) -> list[list[str]]:
    assert resp.status_code == 200, resp.text
    return list(csv.reader(io.StringIO(resp.content.decode("utf-8-sig"), newline="")))


def audits(engine: Engine, pid: uuid.UUID) -> list[Any]:
    with engine.connect() as conn:
        return list(
            conn.execute(
                text("SELECT reason, entity_id FROM audit_records WHERE action = 'exportIssues'")
            )
        )


def test_matches_paged_list_headers_and_audit(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    for i in range(7):
        seed(
            db_engine,
            t,
            pid,
            uid,
            title=f"issue {i}",
            severity="HIGH" if i % 2 else "LOW",
            created_at=datetime(2026, 10, 1, 8, i, tzinfo=UTC),
        )
    seed(db_engine, t, pid, uid, title="x", severity="HIGH", status="CLOSED")
    filters = {"status": "OPEN", "severity": "HIGH"}
    resp = export(client, pid, sub, **filters)
    assert resp.headers["content-type"] == "text/csv; charset=utf-8"
    assert resp.headers["content-disposition"] == (
        f'attachment; filename="issues-{str(pid)[:8]}-20261021.csv"'
    )
    assert resp.content.startswith(b"\xef\xbb\xbf") and b"\r\n" in resp.content
    exported = [r[1] for r in rows(resp)[1:]]
    listed: list[str] = []
    cursor: str | None = None
    while True:
        params = {**filters, "limit": "2", **({"cursor": cursor} if cursor else {})}
        page = client.get(f"/v2/projects/{pid}/issues", params=params, headers=token(sub)).json()
        listed += [i["id"] for i in page["items"]]
        cursor = page["nextCursor"]
        if cursor is None:
            break
    assert exported == listed and len(listed) == 3
    assert [r[1] for r in audits(db_engine, pid)] == [pid]
    assert audits(db_engine, pid)[0][0] == "rows: 3"


def test_assignee_name_title_quoting_and_guard(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    other, _ = user(db_engine, t)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE users SET display_name = 'Ada' WHERE id = :u"), {"u": other})
    seed(db_engine, t, pid, other, title='He said "hi", ok')
    seed(db_engine, t, pid, uid, title="=HYPERLINK(1)", created_at=datetime(2020, 1, 1, tzinfo=UTC))
    data = rows(export(client, pid, sub))
    assert data[0][:3] == ["code", "id", "title"]
    assert [r[2] for r in data[1:]] == ['He said "hi", ok', "'=HYPERLINK(1)"]
    assert data[1][5:7] == [str(other), "Ada"]


def test_timezone_offset_and_overdue_match_list(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE projects SET timezone = 'Asia/Ho_Chi_Minh', code = 'A/B \"x\"', "
                "code_normalized = 'a/b \"x\"' WHERE id = :p"
            ),
            {"p": pid},
        )
    # NOW is 12:00 UTC = 19:00 +07 on 2026-10-21; due 10-21 is not overdue, 10-20 is.
    seed(db_engine, t, pid, uid, title="late", due_date="2026-10-20")
    seed(db_engine, t, pid, uid, title="today", due_date="2026-10-21")
    resp = export(client, pid, sub, overdue="true")
    assert "issues-A_B__x_-20261021.csv" in resp.headers["content-disposition"]
    data = rows(resp)
    assert [r[2] for r in data[1:]] == ["late"] and data[1][8] == "true"
    assert data[1][10].endswith("+07:00")
    assert [r[8] for r in rows(export(client, pid, sub, overdue="false"))[1:]] == ["false"]


def test_cap(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO issues (id, tenant_id, project_id, title, severity, assignee_id, "
                "source_kind) SELECT gen_random_uuid(), :t, :p, 'n', 'LOW', :u, 'GENERAL' "
                "FROM generate_series(1, 5000)"
            ),
            {"t": t, "p": pid, "u": uid},
        )
    assert len(rows(export(client, pid, sub))) == 5001
    seed(db_engine, t, pid, uid)
    resp = export(client, pid, sub)
    assert resp.status_code == 422
    assert resp.json()["code"] == "EXPORT_TOO_LARGE"
    assert resp.json()["details"] == {"limit": 5000}
    assert len(audits(db_engine, pid)) == 1


def test_invalid_params_and_archived(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    for params in ({"cursor": "x"}, {"limit": "5"}, {"discipline": "ARC"}, {"status": "NOPE"}):
        resp = export(client, pid, sub, **params)
        assert resp.status_code == 422, params
        assert resp.json()["code"] == "VALIDATION_FAILED"
    assert export(client, pid, sub, severity="X").status_code == 400
    assert audits(db_engine, pid) == []
    arch = project(db_engine, t, archived=True)
    member(db_engine, t, arch, uid, "VIEWER")
    assert export(client, arch, sub).status_code == 200


def test_source_kind_and_open_filters(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    seed(db_engine, t, pid, uid, title="m-open", source_kind="MODEL", status="OPEN")
    seed(db_engine, t, pid, uid, title="m-closed", source_kind="MODEL", status="CLOSED")
    seed(db_engine, t, pid, uid, title="g-open", source_kind="GENERAL", status="OPEN")

    def titles(**params: str) -> set[str]:
        header, *body = rows(export(client, pid, sub, **params))
        return {r[header.index("title")] for r in body}

    assert titles(sourceKind="MODEL") == {"m-open", "m-closed"}
    assert titles(open="true") == {"m-open", "g-open"}
    assert titles(open="false") == {"m-closed"}
    assert titles(status="CLOSED", open="true") == set()
    for params, path in [
        ({"sourceKind": "FOO"}, "/query/sourceKind"),
        ({"open": "maybe"}, "/query/open"),
    ]:
        resp = export(client, pid, sub, **params)
        assert resp.status_code == 422
        assert resp.json()["fieldErrors"][0]["path"] == path

"""Migration 0033 backfills fingerprints equal to the Python function on real PostgreSQL."""

from __future__ import annotations

from alembic import command
from alembic.config import Config
from sqlalchemy import text

from nanobim_backend.domain.rules.findings import finding_fingerprint
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from tests.conftest import _execute_autocommit
from tests.test_check_runs_repo import Ctx

COLUMNS = (
    "SELECT column_name, is_nullable FROM information_schema.columns "
    "WHERE table_name = :t AND column_name = :c"
)


def test_backfill_equals_python_and_roundtrips(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE findings_0033_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/findings_0033_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0033")
            conn.commit()
        w = Ctx(engine)
        run, _ = w.setup()
        w.put_findings(
            w.finding(run, 1, element_unique_id="Ünï-1/ẞ"),
            w.finding(run, 2, document_key="", element_unique_id="e2", rule_version=3),
        )
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.downgrade(config, "0032")
            conn.commit()
            for table, col in (
                ("check_findings", "fingerprint"),
                ("issues", "finding_fingerprint"),
            ):
                assert conn.execute(text(COLUMNS), {"t": table, "c": col}).first() is None
            for _ in range(2):
                command.upgrade(config, "0033")
                conn.commit()
                rows = conn.execute(
                    text(
                        "SELECT rule_id, rule_version, document_key, element_unique_id, "
                        "fingerprint FROM check_findings ORDER BY ordinal"
                    )
                ).all()
                assert len(rows) == 2
                for r in rows:
                    assert r.fingerprint == finding_fingerprint(
                        str(r.rule_id),
                        int(r.rule_version),
                        w.binding_row.id,
                        str(r.document_key),
                        str(r.element_unique_id),
                    )
                nullable = conn.execute(
                    text(COLUMNS), {"t": "check_findings", "c": "fingerprint"}
                ).one()
                assert nullable.is_nullable == "NO"
                issue_col = conn.execute(
                    text(COLUMNS), {"t": "issues", "c": "finding_fingerprint"}
                ).one()
                assert issue_col.is_nullable == "YES"
                indexes = {
                    r[0]
                    for r in conn.execute(
                        text("SELECT indexname FROM pg_indexes WHERE indexname LIKE '%fingerprint'")
                    )
                }
                assert indexes == {"ix_check_findings_fingerprint", "ix_issues_finding_fingerprint"}
                if _ == 0:
                    command.downgrade(config, "0032")
                    conn.commit()
    finally:
        engine.dispose()

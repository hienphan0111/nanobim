"""0035 creates ``issue_events``, backfills creations and comments, and downgrades cleanly."""

import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy import text

from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from tests.conftest import _execute_autocommit
from tests.test_authorization import project, tenant, user


def test_backfill_and_downgrade(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE issues_0035_backfill")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/issues_0035_backfill")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0034")
            conn.commit()
        t = tenant(engine)
        creator, _ = user(engine, t)
        assignee, _ = user(engine, t)
        pid = project(engine, t)
        plain, moved = uuid.uuid4(), uuid.uuid4()
        attachment = uuid.uuid4()
        with engine.begin() as conn:
            for iid in (plain, moved):
                conn.execute(
                    text(
                        "INSERT INTO issues (id, tenant_id, project_id, title, severity, "
                        "assignee_id, created_by, source_kind, created_at, updated_at) VALUES "
                        "(:i, :t, :p, 't', 'LOW', :a, :c, 'GENERAL', '2026-01-01', '2026-01-01')"
                    ),
                    {"i": iid, "t": t, "p": pid, "a": assignee, "c": creator},
                )
            conn.execute(
                text(
                    "INSERT INTO audit_records (id, tenant_id, project_id, actor_id, action, "
                    "entity_id, entity_revision, correlation_id, outcome) VALUES "
                    "(gen_random_uuid(), :t, :p, :c, 'transitionIssue:REASSIGN', :i, 2, "
                    "gen_random_uuid(), 'SUCCESS')"
                ),
                {"t": t, "p": pid, "c": creator, "i": moved},
            )
            conn.execute(
                text(
                    "INSERT INTO issue_comments (id, tenant_id, project_id, issue_id, author_id, "
                    "text, attachment_revision_ids, created_at) VALUES "
                    "(gen_random_uuid(), :t, :p, :i, :a, 'hi', ARRAY[CAST(:att AS uuid)], "
                    "'2026-02-02')"
                ),
                {"t": t, "p": pid, "i": plain, "a": assignee, "att": attachment},
            )
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0035")
            conn.commit()
        with engine.begin() as conn:
            created = {
                r.issue_id: r
                for r in conn.execute(
                    text("SELECT * FROM issue_events WHERE kind = 'CREATED'")
                ).all()
            }
            assert set(created) == {plain, moved}
            assert created[plain].actor_id == creator and created[plain].to_status == "OPEN"
            assert created[plain].new_assignee_id == assignee
            assert created[moved].new_assignee_id is None
            assert str(created[plain].at).startswith("2026-01-01")
            commented = conn.execute(
                text("SELECT * FROM issue_events WHERE kind = 'COMMENTED'")
            ).all()
            assert len(commented) == 1
            assert commented[0].note == "hi" and commented[0].actor_id == assignee
            assert commented[0].evidence_revision_ids == [attachment]
            assert commented[0].issue_id == plain
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.downgrade(config, "0034")
            conn.commit()
            assert (
                conn.execute(text("SELECT to_regclass('public.issue_events')")).scalar_one() is None
            )
    finally:
        engine.dispose()

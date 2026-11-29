"""The creator index upgrades and downgrades on real PostgreSQL."""

from alembic import command
from alembic.config import Config
from sqlalchemy import text

from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from tests.conftest import _execute_autocommit


def test_created_by_index_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE issues_0032_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/issues_0032_roundtrip")
    probe = text(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' "
        "AND tablename = 'issues' AND indexname = 'ix_issues_created_by'"
    )
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0031")
            conn.commit()
            assert conn.execute(probe).scalar_one_or_none() is None
            for _ in range(2):
                command.upgrade(config, "0032")
                conn.commit()
                definition: str = conn.execute(probe).scalar_one()
                assert definition.endswith(
                    "(tenant_id, project_id, created_by, created_at DESC, id DESC)"
                )
                command.downgrade(config, "0031")
                conn.commit()
                assert conn.execute(probe).scalar_one_or_none() is None
    finally:
        engine.dispose()

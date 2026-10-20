"""Run ``alembic upgrade head`` once per rollout (never from the Uvicorn workers).

Usage: ``python -m nanobim_backend.infra.migrate upgrade``

Concurrent invocations serialize on a PostgreSQL session-level advisory lock.
"""

from __future__ import annotations

import sys
from collections.abc import Sequence
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import text

from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine

# Fixed, arbitrary 64-bit key ("NANOBIM1" as ASCII); every migrator must use this same value.
MIGRATION_LOCK_KEY = 0x4E414E4F42494D31

MIGRATIONS_DIR = Path(__file__).resolve().parent / "migrations"


def upgrade(url: str) -> None:
    """Upgrade the database at ``url`` to head while holding the advisory lock."""
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(url)
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT pg_advisory_lock(:key)"), {"key": MIGRATION_LOCK_KEY})
            conn.commit()
            try:
                config.attributes["connection"] = conn
                command.upgrade(config, "head")
                conn.commit()
            finally:
                conn.rollback()
                conn.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": MIGRATION_LOCK_KEY})
                conn.commit()
    finally:
        engine.dispose()


def main(argv: Sequence[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args != ["upgrade"]:
        print("usage: python -m nanobim_backend.infra.migrate upgrade", file=sys.stderr)
        return 2
    upgrade(Settings.from_env().database_url)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Alembic environment: the URL comes from the settings module, never from a literal."""

from alembic import context
from sqlalchemy.engine import Connection

from nanobim_backend.infra.db import make_engine


def run_migrations(connection: Connection) -> None:
    context.configure(connection=connection, target_metadata=None)
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    connection = context.config.attributes.get("connection")
    if connection is not None:
        run_migrations(connection)
        return
    from nanobim_backend.infra.config import Settings

    engine = make_engine(Settings.from_env().database_url)
    try:
        with engine.connect() as conn:
            run_migrations(conn)
    finally:
        engine.dispose()


if context.is_offline_mode():
    raise RuntimeError("Offline migrations are not supported; run against a database.")
run_migrations_online()

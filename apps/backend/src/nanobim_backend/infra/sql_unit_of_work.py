"""SQLAlchemy ``UnitOfWork``: one ``Session`` and one explicit transaction per use."""

from __future__ import annotations

from types import TracebackType
from typing import Self

from sqlalchemy import Engine
from sqlalchemy.orm import Session, sessionmaker

from nanobim_backend.infra.idempotency_repo import SqlIdempotencyRepository
from nanobim_backend.infra.jobs_repo import SqlJobRepository, SqlOutboxRepository


class SqlUnitOfWork:
    """Implements ``nanobim_backend.app.ports.UnitOfWork`` on a SQLAlchemy engine."""

    def __init__(self, engine: Engine) -> None:
        self._factory = sessionmaker(engine, autoflush=False, expire_on_commit=False)
        self._session: Session | None = None

    @property
    def session(self) -> Session:
        """The active session (infrastructure-only; for SQL-level tests and adapters)."""
        if self._session is None:
            raise RuntimeError("unit of work is not active")
        return self._session

    @property
    def jobs(self) -> SqlJobRepository:
        return SqlJobRepository(self.session)

    @property
    def outbox(self) -> SqlOutboxRepository:
        return SqlOutboxRepository(self.session)

    @property
    def idempotency(self) -> SqlIdempotencyRepository:
        return SqlIdempotencyRepository(self.session)

    def __enter__(self) -> Self:
        if self._session is not None:
            raise RuntimeError("unit of work is already active; nesting is not allowed")
        self._session = self._factory()
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        session = self.session
        try:
            if exc_type is None:
                session.commit()
            else:
                session.rollback()
        except BaseException:
            session.rollback()
            raise
        finally:
            session.close()
            self._session = None

    def rollback(self) -> None:
        self.session.rollback()

"""SQLAlchemy ``UnitOfWork``: one ``Session`` and one explicit transaction per use."""

from __future__ import annotations

from types import TracebackType
from typing import Self

from sqlalchemy import Engine
from sqlalchemy.orm import Session, sessionmaker

from nanobim_backend.app.ports import CredentialCipher, OpenWorkCheck
from nanobim_backend.infra.audit_repo import SqlAuditRepository
from nanobim_backend.infra.basis_repo import SqlBasisRepository
from nanobim_backend.infra.check_runs_repo import SqlCheckRunRepository
from nanobim_backend.infra.devices_repo import SqlDevicesRepository
from nanobim_backend.infra.documents_repo import SqlDocumentsRepository
from nanobim_backend.infra.events_repo import SqlEventRepository
from nanobim_backend.infra.families_repo import SqlFamilyRepository
from nanobim_backend.infra.idempotency_repo import SqlIdempotencyRepository
from nanobim_backend.infra.issue_events_repo import SqlIssueEventRepository
from nanobim_backend.infra.issues_repo import SqlIssueRepository
from nanobim_backend.infra.jobs_repo import SqlJobRepository, SqlOutboxRepository
from nanobim_backend.infra.leases import SqlLeaseRepository
from nanobim_backend.infra.members_repo import SqlMemberRepository
from nanobim_backend.infra.model_bindings_repo import SqlModelBindingRepository
from nanobim_backend.infra.model_snapshots_repo import SqlModelSnapshotRepository
from nanobim_backend.infra.notifications_repo import SqlNotificationRepository
from nanobim_backend.infra.open_work_issues import SqlOpenWorkCheck
from nanobim_backend.infra.project_config_repo import SqlProjectConfigRepository
from nanobim_backend.infra.projects_repo import SqlProjectRepository
from nanobim_backend.infra.provider_credentials_repo import SqlProviderCredentialRepository
from nanobim_backend.infra.references_repo import SqlReferencesRepository
from nanobim_backend.infra.results_repo import SqlResultRepository
from nanobim_backend.infra.ruleset_versions_repo import SqlRulesetVersionRepository
from nanobim_backend.infra.scopes_repo import SqlScopeRepository
from nanobim_backend.infra.settings_scopes_repo import SqlSettingsScopeRepository
from nanobim_backend.infra.sources_repo import SqlSourcesRepository
from nanobim_backend.infra.sweeps import SqlDiagnosticsRepository, SqlSweepRepository
from nanobim_backend.infra.viewpoints_repo import SqlViewpointRepository


class SqlUnitOfWork:
    """Implements ``nanobim_backend.app.ports.UnitOfWork`` on a SQLAlchemy engine."""

    def __init__(self, engine: Engine, credential_cipher: CredentialCipher | None = None) -> None:
        self._cipher = credential_cipher
        self._factory = sessionmaker(
            engine, autoflush=False, expire_on_commit=False, autobegin=False
        )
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

    @property
    def leases(self) -> SqlLeaseRepository:
        return SqlLeaseRepository(self.session)

    @property
    def sweeps(self) -> SqlSweepRepository:
        return SqlSweepRepository(self.session)

    @property
    def diagnostics(self) -> SqlDiagnosticsRepository:
        return SqlDiagnosticsRepository(self.session)

    @property
    def results(self) -> SqlResultRepository:
        return SqlResultRepository(self.session)

    @property
    def scopes(self) -> SqlScopeRepository:
        return SqlScopeRepository(self.session)

    @property
    def events(self) -> SqlEventRepository:
        return SqlEventRepository(self.session)

    @property
    def audit(self) -> SqlAuditRepository:
        return SqlAuditRepository(self.session)

    @property
    def members(self) -> SqlMemberRepository:
        return SqlMemberRepository(self.session)

    @property
    def projects(self) -> SqlProjectRepository:
        return SqlProjectRepository(self.session)

    @property
    def basis(self) -> SqlBasisRepository:
        return SqlBasisRepository(self.session)

    @property
    def project_config(self) -> SqlProjectConfigRepository:
        return SqlProjectConfigRepository(self.session)

    @property
    def notifications(self) -> SqlNotificationRepository:
        return SqlNotificationRepository(self.session)

    @property
    def issues(self) -> SqlIssueRepository:
        return SqlIssueRepository(self.session)

    @property
    def issue_events(self) -> SqlIssueEventRepository:
        return SqlIssueEventRepository(self.session)

    @property
    def settings_scopes(self) -> SqlSettingsScopeRepository:
        return SqlSettingsScopeRepository(self.session)

    @property
    def sources(self) -> SqlSourcesRepository:
        return SqlSourcesRepository(self.session)

    @property
    def documents(self) -> SqlDocumentsRepository:
        return SqlDocumentsRepository(self.session)

    @property
    def references(self) -> SqlReferencesRepository:
        return SqlReferencesRepository(self.session)

    @property
    def devices(self) -> SqlDevicesRepository:
        return SqlDevicesRepository(self.session)

    @property
    def model_bindings(self) -> SqlModelBindingRepository:
        return SqlModelBindingRepository(self.session)

    @property
    def viewpoints(self) -> SqlViewpointRepository:
        return SqlViewpointRepository(self.session)

    @property
    def model_snapshots(self) -> SqlModelSnapshotRepository:
        return SqlModelSnapshotRepository(self.session)

    @property
    def check_runs(self) -> SqlCheckRunRepository:
        return SqlCheckRunRepository(self.session)

    @property
    def ruleset_versions(self) -> SqlRulesetVersionRepository:
        return SqlRulesetVersionRepository(self.session)

    @property
    def families(self) -> SqlFamilyRepository:
        return SqlFamilyRepository(self.session)

    @property
    def provider_credentials(self) -> SqlProviderCredentialRepository:
        return SqlProviderCredentialRepository(self.session, self._cipher)

    @property
    def open_work(self) -> OpenWorkCheck:
        return SqlOpenWorkCheck(self.session)

    def __enter__(self) -> Self:
        if self._session is not None:
            raise RuntimeError("unit of work is already active; nesting is not allowed")
        session = self._factory()
        session.begin()
        self._session = session
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        session = self.session
        try:
            if exc_type is None and session.in_transaction():
                session.commit()
            elif exc_type is not None:
                session.rollback()
        except BaseException:
            session.rollback()
            raise
        finally:
            session.close()
            self._session = None

    def rollback(self) -> None:
        self.session.rollback()

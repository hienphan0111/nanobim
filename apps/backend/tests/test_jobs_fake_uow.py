"""``accept_job`` runs against an in-memory unit of work: the use case needs no database."""

import uuid
from collections.abc import Mapping
from types import TracebackType
from typing import Any, Self

import pytest

from nanobim_backend.app.jobs import JOB_ACCEPTED_TOPIC, accept_job
from nanobim_backend.app.ports import (
    AuditRepository,
    BasisRepository,
    CheckRunRepository,
    DeviceRepository,
    DiagnosticsRepository,
    DocumentsRepository,
    EventRepository,
    FamilyRepository,
    IdempotencyRepository,
    IssueEventRepository,
    IssueRepository,
    LeaseRepository,
    MemberRepository,
    ModelBindingRepository,
    ModelSnapshotRepository,
    NotificationRepository,
    OpenWorkCheck,
    ProjectConfigRepository,
    ProjectRepository,
    ProviderCredentialRepository,
    ReferencesRepository,
    ResultRepository,
    RulesetVersionRepository,
    ScopeRepository,
    SettingsScopeRepository,
    SourcesRepository,
    SweepRepository,
    ViewpointRepository,
)
from nanobim_backend.domain.jobs import JobSpec, JobState, RetryClass

SPEC = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)


class FakeJobs:
    def __init__(self) -> None:
        self.rows: list[dict[str, Any]] = []

    def insert_job(self, job_id: uuid.UUID, *args: Any) -> None:
        self.rows.append({"id": job_id, "args": args})

    def get_job(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
    ) -> Mapping[str, Any] | None:
        return next((r for r in self.rows if r["id"] == job_id), None)

    def lock_job(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
    ) -> Mapping[str, Any] | None:
        return self.get_job(tenant_id, project_id, job_id)

    def apply_cancel(
        self, job_id: uuid.UUID, state: JobState, reason: str, *, bump_fencing_token: bool
    ) -> Mapping[str, Any]:
        raise NotImplementedError


class FakeOutbox:
    def __init__(self, fail: bool) -> None:
        self.fail = fail
        self.rows: list[dict[str, Any]] = []

    def insert_outbox(
        self,
        event_id: uuid.UUID,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        topic: str,
        payload: Mapping[str, Any],
    ) -> None:
        if self.fail:
            raise RuntimeError("outbox down")
        self.rows.append({"topic": topic, "payload": payload})

    def accepted_job_payload(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
    ) -> Mapping[str, Any] | None:
        return None


class FakeUnitOfWork:
    def __init__(self, fail_outbox: bool = False) -> None:
        self._jobs = FakeJobs()
        self._outbox = FakeOutbox(fail_outbox)
        self.committed = False
        self.rolled_back = False

    @property
    def jobs(self) -> FakeJobs:
        return self._jobs

    @property
    def outbox(self) -> FakeOutbox:
        return self._outbox

    @property
    def idempotency(self) -> IdempotencyRepository:
        raise NotImplementedError

    @property
    def leases(self) -> LeaseRepository:
        raise NotImplementedError

    @property
    def sweeps(self) -> SweepRepository:
        raise NotImplementedError

    @property
    def diagnostics(self) -> DiagnosticsRepository:
        raise NotImplementedError

    @property
    def results(self) -> ResultRepository:
        raise NotImplementedError

    @property
    def scopes(self) -> ScopeRepository:
        raise NotImplementedError

    @property
    def events(self) -> EventRepository:
        raise NotImplementedError

    @property
    def audit(self) -> AuditRepository:
        raise NotImplementedError

    @property
    def members(self) -> MemberRepository:
        raise NotImplementedError

    @property
    def projects(self) -> ProjectRepository:
        raise NotImplementedError

    @property
    def notifications(self) -> NotificationRepository:
        raise NotImplementedError

    @property
    def issues(self) -> IssueRepository:
        raise NotImplementedError

    @property
    def issue_events(self) -> IssueEventRepository:
        raise NotImplementedError

    @property
    def settings_scopes(self) -> SettingsScopeRepository:
        raise NotImplementedError

    @property
    def sources(self) -> SourcesRepository:
        raise NotImplementedError

    @property
    def documents(self) -> DocumentsRepository:
        raise NotImplementedError

    @property
    def project_config(self) -> ProjectConfigRepository:
        raise NotImplementedError

    @property
    def basis(self) -> BasisRepository:
        raise NotImplementedError

    @property
    def references(self) -> ReferencesRepository:
        raise NotImplementedError

    @property
    def devices(self) -> DeviceRepository:
        raise NotImplementedError

    @property
    def model_bindings(self) -> ModelBindingRepository:
        raise NotImplementedError

    @property
    def viewpoints(self) -> ViewpointRepository:
        raise NotImplementedError

    @property
    def model_snapshots(self) -> ModelSnapshotRepository:
        raise NotImplementedError

    @property
    def check_runs(self) -> CheckRunRepository:
        raise NotImplementedError

    @property
    def ruleset_versions(self) -> RulesetVersionRepository:
        raise NotImplementedError

    @property
    def families(self) -> FamilyRepository:
        raise NotImplementedError

    @property
    def provider_credentials(self) -> ProviderCredentialRepository:
        raise NotImplementedError

    @property
    def open_work(self) -> OpenWorkCheck:
        raise NotImplementedError

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        if exc_type is None:
            self.committed = True
        else:
            self.rollback()

    def rollback(self) -> None:
        self.rolled_back = True


def test_accept_job_writes_job_and_outbox_then_commits() -> None:
    uow = FakeUnitOfWork()
    tenant, project, actor, corr = (uuid.uuid4() for _ in range(4))
    job_id = accept_job(uow, tenant, project, actor, SPEC, corr)
    assert uow.committed and not uow.rolled_back
    assert uow.jobs.get_job(tenant, project, job_id) is not None
    assert uow.outbox.rows[0]["topic"] == JOB_ACCEPTED_TOPIC
    assert uow.outbox.rows[0]["payload"]["jobId"] == str(job_id)


def test_accept_job_rolls_back_when_outbox_fails() -> None:
    uow = FakeUnitOfWork(fail_outbox=True)
    tenant, project, actor, corr = (uuid.uuid4() for _ in range(4))
    with pytest.raises(RuntimeError):
        accept_job(uow, tenant, project, actor, SPEC, corr)
    assert uow.rolled_back and not uow.committed

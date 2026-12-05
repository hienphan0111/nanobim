"""Ports the application layer depends on; infrastructure implements them (ARCH-5)."""

from __future__ import annotations

import uuid
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from types import TracebackType
from typing import BinaryIO, Literal, Protocol, Self

from cryptography.hazmat.primitives.asymmetric.ec import EllipticCurvePublicKey
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPublicKey

from nanobim_backend.domain.jobs import JobSpec, JobState
from nanobim_backend.domain.leases import ClaimedJob, ExpiredJob, Lease


class LockTimeout(Exception):
    """A row lock was not granted within the bounded wait."""


class ChecksumMismatch(Exception):
    """The bytes handed to ``ObjectStore.put`` do not hash to the declared SHA-256."""


class ObjectNotFound(Exception):
    """No object exists under the requested key."""


class ObjectTooLarge(Exception):
    """An object holds more bytes than the caller allowed."""


@dataclass(frozen=True)
class ObjectStat:
    size_bytes: int
    sha256_hex: str


@dataclass(frozen=True)
class ObjectInfo:
    key: str
    created_at: datetime
    size: int


class ObjectStore(Protocol):
    """Immutable-bytes storage limited to operations of the standard S3 API (DEC2-16)."""

    def put(self, key: str, data: bytes, sha256: str) -> None:
        """Store ``data``; raises ``ChecksumMismatch`` unless ``sha256`` (hex) matches."""
        ...

    def get(self, key: str) -> bytes:
        """Raises ``ObjectNotFound`` for an unknown key."""
        ...

    def delete(self, key: str) -> None:
        """Remove the object; deleting an absent key is not an error (as in S3)."""
        ...

    def list(self, prefix: str) -> Iterable[ObjectInfo]: ...

    def presign_put(
        self, key: str, *, content_type: str, sha256_hex: str, expires_in: timedelta
    ) -> str:
        """Presigned ``PUT`` URL whose signature covers ``Content-Type`` and the SHA-256."""
        ...

    def presign_get(self, key: str, *, expires_in: timedelta) -> str: ...

    def head(self, key: str) -> ObjectStat:
        """Size and lowercase hex SHA-256; raises ``ObjectNotFound`` for an unknown key."""
        ...

    def read_into(self, key: str, fileobj: BinaryIO, *, max_bytes: int) -> int:
        """Stream the object into ``fileobj``; raises ``ObjectTooLarge`` beyond ``max_bytes``."""
        ...

    def read_prefix(self, key: str, length: int) -> bytes:
        """The first ``length`` bytes (fewer for a shorter object)."""
        ...


@dataclass(frozen=True)
class LeasedJob:
    """A locked job row as seen by ``publish_result``: owner, publication and lease status."""

    tenant_id: uuid.UUID
    project_id: uuid.UUID
    requested_by: uuid.UUID
    state: str
    result_sha256: str | None
    holds_lease: bool


@dataclass(frozen=True)
class JobResultState:
    """A locked job row as seen by ``cleanup_orphans``."""

    state: str
    fencing_token: int
    result_object_key: str | None


@dataclass(frozen=True)
class IdempotencyRecordKey:
    """Primary key of a stored idempotency record."""

    tenant_id: str
    actor_id: str
    operation_id: str
    key: uuid.UUID


@dataclass(frozen=True)
class IdempotencyRecord:
    request_hash: bytes
    status_code: int | None
    response_body: object
    response_headers: Mapping[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class FencedWrite:
    """Outcome of a fenced update: revision before and after, and the resulting state."""

    previous_revision: int
    revision: int
    state: str


class JobRepository(Protocol):
    def insert_job(
        self,
        job_id: uuid.UUID,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        requested_by: uuid.UUID,
        spec: JobSpec,
        correlation_id: uuid.UUID,
    ) -> None: ...

    def get_job(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
    ) -> Mapping[str, object] | None:
        """Return the job only when it belongs to the tenant and project."""
        ...

    def lock_job(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
    ) -> Mapping[str, object] | None:
        """Like ``get_job`` but takes the row lock (``FOR UPDATE``) and reads the locked row."""
        ...

    def apply_cancel(
        self,
        job_id: uuid.UUID,
        state: JobState,
        reason: str,
        *,
        bump_fencing_token: bool,
    ) -> Mapping[str, object]:
        """Move a locked job to ``state``, store the reason and ``cancel_requested_at`` (database
        statement clock) and return the updated row (including the post-update ``revision``)."""
        ...


class OutboxRepository(Protocol):
    def insert_outbox(
        self,
        event_id: uuid.UUID,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        topic: str,
        payload: Mapping[str, object],
    ) -> None: ...

    def accepted_job_payload(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
    ) -> Mapping[str, object] | None:
        """The ``payload`` of the job's ``job.accepted`` row (jobs have no payload column)."""
        ...


class AuthorizationCheck(Protocol):
    def still_allowed(
        self,
        uow: UnitOfWork,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        actor_id: uuid.UUID,
        job_kind: str,
    ) -> bool:
        """Whether ``actor_id`` may still run ``job_kind`` in the project right now.

        Runs inside the claim transaction of ``uow`` and must read through it, so the locks it
        takes are held until the job is marked authorized or revoked.
        """
        ...


class LeaseRepository(Protocol):
    """Lease persistence. All time comparisons use the database statement clock."""

    def claim_candidate(self, worker_id: uuid.UUID, lease_seconds: float) -> ClaimedJob | None:
        """Lock and lease the next due QUEUED job (one row); not yet authorization-checked."""
        ...

    def mark_authorized(self, claimed: ClaimedJob, lease_seconds: float) -> Lease:
        """Stamp ``authorization_checked_at`` and restart the lease from the statement clock."""
        ...

    def fail_authorization_revoked(self, claimed: ClaimedJob, error: Mapping[str, object]) -> int:
        """Fail the claimed job; return its post-update ``revision``."""
        ...

    def heartbeat(self, lease: Lease) -> Lease:
        """Extend the lease; raises ``LeaseLost`` unless the caller holds the current token."""
        ...

    def read_state(self, lease: Lease) -> JobState:
        """Current state under the caller's fencing token; raises ``LeaseLost`` otherwise."""
        ...

    def fenced_update(self, lease: Lease, **changes: object) -> FencedWrite:
        """Write ``changes`` under the fencing token; raises ``LeaseLost`` on zero rows."""
        ...

    def lock_job(self, lease: Lease) -> LeasedJob:
        """Lock the job row ``FOR UPDATE`` and report it; raises ``LeaseLost`` if it is missing.

        ``holds_lease`` is evaluated after the lock is held, with the statement clock.
        """
        ...

    def publish_result(
        self, lease: Lease, state: str, result_object_key: str, result_sha256: str
    ) -> int:
        """Fenced: terminal ``state``, progress 1 and the result columns; ``LeaseLost`` if stale.
        Returns the post-update ``revision``."""
        ...

    def fail_leased(self, lease: Lease, error: Mapping[str, object]) -> int:
        """Fenced: mark the leased job ``FAILED`` with ``error``; ``LeaseLost`` if stale.
        Returns the post-update ``revision``."""
        ...


class ResultRepository(Protocol):
    def lock_job(self, job_id: uuid.UUID) -> JobResultState | None:
        """Lock the job row ``FOR UPDATE`` (None if absent), serializing with ``publish_result``."""
        ...

    def database_now(self) -> datetime:
        """The database statement clock."""
        ...


@dataclass(frozen=True)
class JobDiagnostics:
    """Operational counters; ``oldest_queued_age_seconds`` is ``None`` with an empty queue."""

    stalled_leases: int
    retry_exhausted: int
    reconcile_required: int
    oldest_queued_age_seconds: float | None


class SweepRepository(Protocol):
    """Expired-lease transitions. Every write bumps ``fencing_token`` and clears the lease."""

    def lock_expired(self, limit: int) -> list[ExpiredJob]:
        """Lock up to ``limit`` RUNNING/CANCEL_REQUESTED jobs past ``lease_until``, skipping
        rows another sweeper holds."""
        ...

    def requeue(self, job: ExpiredJob, delay_seconds: float) -> None:
        """Back to QUEUED with ``not_before`` = statement clock + delay."""
        ...

    def finish(self, job: ExpiredJob, state: str, error: Mapping[str, object] | None) -> int:
        """Terminal transition; returns the post-update ``revision``."""
        ...


class DiagnosticsRepository(Protocol):
    def job_diagnostics(self) -> JobDiagnostics: ...


class IdempotencyRepository(Protocol):
    def reserve(
        self,
        record: IdempotencyRecordKey,
        request_hash: bytes,
        expires_at: datetime,
        now: datetime,
        lock_timeout_seconds: float,
    ) -> bool:
        """Insert a placeholder (or take over an expired one); False if a live record exists.

        Waits at most ``lock_timeout_seconds`` for a concurrent holder, then raises
        ``LockTimeout``.
        """
        ...

    def load(self, record: IdempotencyRecordKey) -> IdempotencyRecord: ...

    def store(
        self,
        record: IdempotencyRecordKey,
        status_code: int,
        body: object,
        headers: Mapping[str, str],
    ) -> None: ...

    def purge(self, limit: int) -> int:
        """Delete at most ``limit`` records expired by the database clock; return the count."""
        ...


@dataclass(frozen=True)
class UserRecord:
    user_id: uuid.UUID
    tenant_id: uuid.UUID
    active: bool
    display_name: str = ""
    email: str | None = None


@dataclass(frozen=True)
class MembershipRecord:
    """A user's standing in a project; a user without a membership has no roles and is inactive."""

    project_archived: bool
    roles: frozenset[str]
    active: bool
    granted: frozenset[str] = frozenset()


class ScopeRepository(Protocol):
    """Identity lookups; the tenant always comes from the principal (never the client)."""

    def resolve_user(self, issuer: str, subject: str) -> UserRecord | None: ...

    def tenant_by_issuer(self, issuer: str) -> uuid.UUID | None: ...

    def provision_user(
        self,
        tenant_id: uuid.UUID,
        issuer: str,
        subject: str,
        display_name: str,
        email: str | None,
    ) -> None:
        """Insert the user if absent (``ON CONFLICT DO NOTHING``); an existing row is untouched."""
        ...

    def refresh_user_profile(
        self, user_id: uuid.UUID, display_name: str, email: str | None
    ) -> None:
        """Update the profile fields only; ``active`` is never touched."""
        ...

    def project_membership(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> MembershipRecord | None:
        """None if the project is not in ``tenant_id``; archived/inactive are flags."""
        ...

    def lock_project_membership(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> MembershipRecord | None:
        """``project_membership`` that locks the project row, then the membership row, FOR SHARE."""
        ...

    def lock_membership(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> MembershipRecord | None:
        """``project_membership`` that locks the membership row FOR SHARE until commit."""
        ...

    def lock_active_user(self, tenant_id: uuid.UUID, user_id: uuid.UUID) -> bool:
        """Whether the tenant user is active, locking the user row FOR SHARE until commit."""
        ...


@dataclass(frozen=True)
class EventRecord:
    """A stored event envelope. ``seq`` is the internal replay order and is never exposed."""

    seq: int
    event_id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    type: str
    schema_version: str
    aggregate_id: uuid.UUID
    aggregate_revision: int
    occurred_at: datetime
    correlation_id: uuid.UUID
    causation_id: uuid.UUID | None
    payload: Mapping[str, object]


class EventRepository(Protocol):
    def append(self, event: EventRecord) -> None:
        """Insert in the open transaction; ``event.seq`` is ignored (assigned by the database).

        A duplicate (aggregate, type, revision) raises the driver's integrity error.
        """
        ...

    def read_after(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, after_seq: int, limit: int
    ) -> list[EventRecord]:
        """Events of the project with ``seq > after_seq`` in ``seq`` order, at most ``limit``."""
        ...

    def seq_of(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, event_id: uuid.UUID
    ) -> int | None: ...

    def oldest_seq(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> int | None: ...

    def latest_seq(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> int | None:
        """Highest ``seq`` of the project, or ``None`` when it has no events."""
        ...


@dataclass(frozen=True)
class AuditRecord:
    """A stored audit row. ``reason`` is internal and never exposed by ``readAudit``."""

    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID | None
    actor_id: uuid.UUID
    action: str
    entity_id: uuid.UUID
    entity_revision: int
    outcome: str
    correlation_id: uuid.UUID
    reason: str | None
    occurred_at: datetime


class AuditRepository(Protocol):
    def append(self, record: AuditRecord) -> None:
        """Insert in the open transaction; ``occurred_at`` is assigned by the database."""
        ...

    def read_page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[AuditRecord]:
        """Rows by ``occurred_at DESC, id DESC`` strictly after the keyset position."""
        ...


@dataclass(frozen=True)
class MemberRow:
    """One project membership as listed by ``listMembers``."""

    user_id: uuid.UUID
    roles: tuple[str, ...]
    active: bool
    revision: int
    display_name: str


@dataclass(frozen=True)
class ListedMember(MemberRow):
    """A listed membership with its keyset position (``created_at`` is never exposed)."""

    created_at: datetime


@dataclass(frozen=True)
class LockedProject:
    """Project state read under the row lock."""

    members_revision: int
    archived: bool


class MemberRepository(Protocol):
    def list(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[ListedMember]:
        """Memberships (active and inactive) by ``(created_at, user_id)``, after ``after``."""
        ...

    def members_revision(self, project_id: uuid.UUID) -> int:
        """Read the member-set revision and prevent changes until this transaction ends.

        Call before ``list`` so the revision and rows describe the same member set.
        Member mutations must bump this revision in the same transaction as their row changes.
        """
        ...

    def lock_project(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> LockedProject | None:
        """Lock the project row ``FOR UPDATE``; None if it is not in ``tenant_id``."""
        ...

    def lock_members(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_ids: Iterable[uuid.UUID]
    ) -> dict[uuid.UUID, MemberRow]:
        """Lock and return the existing membership rows (active or not) of ``user_ids``."""
        ...

    def active_manager_ids(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> set[uuid.UUID]:
        """Users with an active ``PROJECT_MANAGER`` membership."""
        ...

    def active_tenant_users(
        self, tenant_id: uuid.UUID, user_ids: Iterable[uuid.UUID]
    ) -> set[uuid.UUID]:
        """The subset of ``user_ids`` that are active users of the tenant."""
        ...

    def display_names(
        self, tenant_id: uuid.UUID, user_ids: Iterable[uuid.UUID]
    ) -> dict[uuid.UUID, str]:
        """Display name, else e-mail, else empty, for each of ``user_ids`` found in the tenant."""
        ...

    def save(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        user_id: uuid.UUID,
        roles: tuple[str, ...],
        active: bool,
        *,
        exists: bool,
    ) -> int:
        """Insert (revision 1) or update a membership, bumping its revision; returns it."""
        ...

    def delete_grants(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> None:
        """Delete every capability grant of the membership."""
        ...

    def bump_members_revision(self, project_id: uuid.UUID) -> int:
        """Increment ``projects.members_revision`` by one; returns the new value."""
        ...


@dataclass(frozen=True)
class OpenWork:
    open_issue_count: int
    pending_approval_count: int


class OpenWorkCheck(Protocol):
    def open_work(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> OpenWork:
        """Open issues assigned to, and pending approvals awaiting, ``user_id`` in the project."""
        ...


@dataclass(frozen=True)
class ProjectFilters:
    """Already-validated list filters; ``archived`` ``None`` means both states."""

    q: str | None = None
    phase: str | None = None
    archived: bool | None = None


@dataclass(frozen=True)
class ProjectRow:
    """One ``projects`` row as read by ``listProjects`` and ``getProject``."""

    id: uuid.UUID
    code: str
    name: str
    owner_id: uuid.UUID
    mode: str
    phase: str | None
    timezone: str
    start_date: date | None
    end_date: date | None
    archived_at: datetime | None
    revision: int
    created_at: datetime
    settings_scope_id: uuid.UUID


class ProjectRepository(Protocol):
    def list_for_member(
        self,
        tenant_id: uuid.UUID,
        user_id: uuid.UUID,
        filters: ProjectFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[ProjectRow]:
        """Projects where ``user_id`` has an active membership, newest first.

        Ordered ``created_at DESC, id DESC``, strictly after the ``(created_at, id)`` keyset
        position of the last row already delivered.
        """
        ...

    def get(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow | None: ...

    def insert(
        self,
        project_id: uuid.UUID,
        tenant_id: uuid.UUID,
        *,
        code: str,
        code_normalized: str,
        name: str,
        owner_id: uuid.UUID,
        mode: str,
        phase: str | None,
        timezone: str,
        start_date: date | None,
        end_date: date | None,
    ) -> ProjectRow | None:
        """Insert with revision 1; None when ``(tenant, code_normalized)`` is already taken.

        The unique constraint decides (``ON CONFLICT DO NOTHING``), so concurrent inserts of the
        same code cannot both succeed, and the open transaction stays usable. The project's
        PROJECT settings scope is created in the same statement; its id is ``settings_scope_id``.
        """
        ...

    def lock(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow | None:
        """Read the project ``FOR UPDATE``; None if it is not in ``tenant_id``."""
        ...

    def lock_shared(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow | None:
        """Read the project ``FOR SHARE``; None if it is not in ``tenant_id``."""
        ...

    def update(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, changes: Mapping[str, object]
    ) -> ProjectRow | None:
        """Apply column ``changes`` to a locked project, bumping ``revision`` and ``updated_at``.

        ``changes`` keys are ``code``, ``code_normalized``, ``name``, ``owner_id``, ``mode``,
        ``phase``, ``timezone``, ``start_date``, ``end_date``. None when the unique code
        constraint rejects it; the open transaction stays usable.
        """
        ...

    def archive(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow:
        """Set ``archived_at`` on a locked project, bumping ``revision`` and ``updated_at``."""
        ...


@dataclass(frozen=True)
class ProjectConfigRow:
    """One immutable ``project_config_versions`` row; ``values`` is the resolved array."""

    id: uuid.UUID
    project_id: uuid.UUID
    sequence: int
    values: list[dict[str, object]]
    effective_hash: str
    reason: str
    created_by: uuid.UUID
    created_at: datetime


class ProjectConfigRepository(Protocol):
    def head(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectConfigRow | None:
        """The version with the highest ``sequence``; None only if the project has none."""
        ...

    def insert(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        *,
        sequence: int,
        values: Sequence[Mapping[str, object]],
        effective_hash: str,
        reason: str,
        created_by: uuid.UUID,
    ) -> ProjectConfigRow:
        """Append a version. The caller holds the project row ``FOR UPDATE`` (or just created
        it) so ``sequence`` cannot race; the unique ``(tenant, project, sequence)`` is the
        backstop."""
        ...


@dataclass(frozen=True)
class BasisVersionRow:
    """One ``basis_versions`` row; the content columns never change after insert."""

    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    sequence: int
    source_revision_ids: list[uuid.UUID]
    assumptions: str | None
    effective_date: date
    created_by: uuid.UUID
    created_at: datetime
    state: str
    revision: int
    updated_at: datetime


@dataclass(frozen=True)
class ActiveReferenceSource:
    """A locked ``APPROVED_ACTIVE`` reference and the source revision it names."""

    id: uuid.UUID
    source_revision_id: uuid.UUID


class BasisRepository(Protocol):
    def insert(self, row: BasisVersionRow) -> None: ...

    def next_sequence(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> int:
        """``max(sequence) + 1``; the caller holds the project row ``FOR UPDATE``."""
        ...

    def list_page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        after_sequence: int | None,
        limit: int,
    ) -> list[BasisVersionRow]:
        """Descending ``sequence``, strictly below ``after_sequence``, at most ``limit``."""
        ...

    def lock_active_references_for_sources(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        source_revision_ids: Sequence[uuid.UUID],
    ) -> list[ActiveReferenceSource]:
        """``APPROVED_ACTIVE`` references of those source revisions, ``FOR SHARE`` in id order."""
        ...

    def insert_approval_record(self, row: ApprovalRecordRow) -> None: ...

    def lock(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, basis_id: uuid.UUID
    ) -> BasisVersionRow | None:
        """The row ``FOR UPDATE``; ``None`` when absent or in another project or tenant."""
        ...

    def lock_active(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> BasisVersionRow | None:
        """The project's ``APPROVED_ACTIVE`` row ``FOR UPDATE``, if any."""
        ...

    def set_state(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        basis_id: uuid.UUID,
        expected_revision: int,
        state: str,
    ) -> BasisVersionRow | None:
        """Set ``state`` and bump ``revision``; ``None`` when the revision moved."""
        ...


@dataclass(frozen=True)
class NotificationFilters:
    """Already-validated inbox filters; ``read`` ``None`` means both states."""

    q: str | None = None
    read: bool | None = None


@dataclass(frozen=True)
class NotificationRow:
    """One ``notifications`` row."""

    id: uuid.UUID
    event_id: uuid.UUID
    recipient_id: uuid.UUID
    project_id: uuid.UUID
    issue_id: uuid.UUID | None
    type: str
    created_at: datetime
    read_at: datetime | None
    issue_code: str | None = None
    issue_title: str | None = None


class NotificationRepository(Protocol):
    def insert(
        self,
        notification_id: uuid.UUID,
        tenant_id: uuid.UUID,
        *,
        recipient_id: uuid.UUID,
        project_id: uuid.UUID,
        event_id: uuid.UUID,
        issue_id: uuid.UUID | None,
        type: str,
        issue_code: str | None = None,
        issue_title: str | None = None,
    ) -> bool:
        """Insert unread; False when ``(recipient_id, event_id)`` already exists (no duplicate)."""
        ...

    def active_member_roles(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID
    ) -> dict[uuid.UUID, tuple[str, ...]]:
        """Roles of every active member of the project who is an active tenant user."""
        ...

    def awaiting_review(
        self, tenant_id: uuid.UUID, issue_id: uuid.UUID, user_id: uuid.UUID, can_verify: bool
    ) -> bool:
        """Whether the issue now matches the ``awaitingMyReview`` predicate for ``user_id``."""
        ...

    def list_for_recipient(
        self,
        tenant_id: uuid.UUID,
        recipient_id: uuid.UUID,
        filters: NotificationFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[NotificationRow]:
        """The recipient's notifications, ``created_at DESC, id DESC``, strictly after ``after``."""
        ...

    def lock(
        self, tenant_id: uuid.UUID, recipient_id: uuid.UUID, notification_id: uuid.UUID
    ) -> NotificationRow | None:
        """Read the recipient's notification ``FOR UPDATE``; None if absent or not theirs."""
        ...

    def mark_read(self, tenant_id: uuid.UUID, notification_id: uuid.UUID) -> NotificationRow:
        """Set ``read_at = now()`` on a locked, unread notification."""
        ...


@dataclass(frozen=True)
class SettingsScopeRow:
    """One ``settings_scopes`` row; ``values`` holds only the keys set in this scope."""

    id: uuid.UUID
    tenant_id: uuid.UUID
    kind: str
    owner_id: uuid.UUID
    revision: int
    values: Mapping[str, object]
    updated_at: datetime


class SettingsScopeRepository(Protocol):
    def ensure(self, tenant_id: uuid.UUID, kind: str, owner_id: uuid.UUID) -> SettingsScopeRow:
        """Create the row if absent (race-safe) and return it."""
        ...

    def get(self, tenant_id: uuid.UUID, scope_id: uuid.UUID) -> SettingsScopeRow | None: ...

    def lock(self, tenant_id: uuid.UUID, scope_id: uuid.UUID) -> SettingsScopeRow | None:
        """``SELECT … FOR UPDATE`` of the row, or ``None`` outside the tenant."""
        ...

    def lock_shared(self, tenant_id: uuid.UUID, scope_id: uuid.UUID) -> SettingsScopeRow | None:
        """``SELECT … FOR SHARE`` of the row, or ``None`` outside the tenant."""
        ...

    def update_values(
        self,
        tenant_id: uuid.UUID,
        scope_id: uuid.UUID,
        values: Mapping[str, object],
        revision: int,
    ) -> SettingsScopeRow | None: ...


@dataclass(frozen=True)
class UploadIntentRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    created_by: uuid.UUID
    purpose: str
    file_name: str
    mime_type: str
    size_bytes: int
    sha256: str
    object_key: str
    state: str
    expires_at: datetime
    created_at: datetime
    finalized_at: datetime | None


@dataclass(frozen=True)
class SourceAssetRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    kind: str
    original_name: str
    created_by: uuid.UUID
    created_at: datetime
    upload_id: uuid.UUID | None


@dataclass(frozen=True)
class SourceRevisionRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    asset_id: uuid.UUID
    number: int
    sha256: str
    size_bytes: int
    object_key: str
    state: str
    reject_reason: str | None
    detected_type: str | None
    page_manifest: Mapping[str, object] | None
    revision: int
    created_at: datetime
    updated_at: datetime


class SourcesRepository(Protocol):
    def insert_intent(self, intent: UploadIntentRow) -> None: ...

    def lock_intent(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, upload_id: uuid.UUID
    ) -> UploadIntentRow | None:
        """``SELECT … FOR UPDATE``; ``None`` when absent or in another tenant/project."""
        ...

    def mark_intent(self, upload_id: uuid.UUID, state: str, finalized_at: datetime | None) -> None:
        """Set the intent state (and ``finalized_at``)."""
        ...

    def insert_asset_with_revision(
        self, asset: SourceAssetRow, revision: SourceRevisionRow
    ) -> None:
        """Insert the asset and its first revision in the current transaction."""
        ...

    def get_source_revision(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> SourceRevisionRow | None: ...

    def get_intent_of_revision(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> UploadIntentRow | None:
        """The upload intent the revision's asset was created from; no lock."""
        ...

    def lock_source_revision(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> SourceRevisionRow | None: ...

    def lock_source_revision_for_share(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> SourceRevisionRow | None:
        """``SELECT … FOR SHARE``: a concurrent state change waits until this transaction ends."""
        ...

    def set_source_state(
        self,
        revision_id: uuid.UUID,
        expected_revision: int,
        state: str,
        reject_reason: str | None,
        detected_type: str | None,
        page_manifest: Mapping[str, object] | None,
    ) -> bool:
        """Update and bump ``revision``; ``False`` (nothing changed) when it is stale."""
        ...

    def lock_asset_head(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, asset_id: uuid.UUID
    ) -> tuple[SourceAssetRow, SourceRevisionRow] | None:
        """The asset and its highest-``number`` revision, locked ``FOR SHARE``.

        ``None`` when the asset is absent or in another tenant/project.
        """
        ...

    def list_expired_pending_intents(self, now: datetime, limit: int) -> list[UploadIntentRow]:
        """``PENDING`` intents with ``expires_at <= now``, oldest first, at most ``limit``.

        The rows are locked ``FOR UPDATE SKIP LOCKED`` until the transaction ends: rows another
        transaction holds are skipped, so concurrent callers never get the same intent.
        """
        ...


@dataclass(frozen=True)
class DesignDocumentRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    code: str
    name: str
    kind: str
    owner_id: uuid.UUID
    calc_run_id: uuid.UUID | None
    current_revision_id: uuid.UUID
    revision: int
    created_by: uuid.UUID
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class DocumentRevisionRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    document_id: uuid.UUID
    source_revision_id: uuid.UUID
    revision_label: str
    created_at: datetime
    owner_id: uuid.UUID | None = None
    effective_date: date | None = None
    external_url: str | None = None
    created_by: uuid.UUID | None = None


@dataclass(frozen=True)
class DocumentView:
    """A document joined with its current revision's source revision."""

    document: DesignDocumentRow
    source_revision_id: uuid.UUID
    source_state: str
    page_count: int | None


@dataclass(frozen=True)
class DocumentRevisionView:
    """A document revision joined with its source revision."""

    revision: DocumentRevisionRow
    source_state: str
    sha256: str
    page_manifest: Mapping[str, object] | None
    asset_id: uuid.UUID
    source_revision_number: int


@dataclass(frozen=True)
class DocumentFilters:
    """Already-validated document list filters; ``None`` means no filter."""

    kind: str | None = None
    source_states: Sequence[str] | None = None
    q: str | None = None


class DocumentCodeTaken(Exception):
    """Another document in the project already uses the code."""


class DocumentRevisionLabelTaken(Exception):
    """The document already has a revision with the label."""


class DocumentsRepository(Protocol):
    def insert_document_with_first_revision(
        self, document: DesignDocumentRow, revision: DocumentRevisionRow
    ) -> None:
        """Insert both rows; the deferred FK is checked at commit.

        Raises ``DocumentCodeTaken`` on a duplicate ``(project_id, code)``.
        """
        ...

    def get_document(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, document_id: uuid.UUID
    ) -> DocumentView | None: ...

    def list_documents(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        filters: DocumentFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[DocumentView]:
        """Ascending ``(created_at, id)`` strictly after ``after``, at most ``limit``."""
        ...

    def get_document_revision(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, revision_id: uuid.UUID
    ) -> DocumentRevisionView | None: ...

    def lock_document(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, document_id: uuid.UUID
    ) -> DesignDocumentRow | None:
        """``SELECT … FOR UPDATE``; ``None`` when absent or in another tenant/project."""
        ...

    def append_revision(
        self, revision: DocumentRevisionRow, expected_revision: int, now: datetime
    ) -> int:
        """Insert the revision, make it current and bump ``revision``; return the new number.

        The caller holds the document lock. Raises ``DocumentRevisionLabelTaken`` on a duplicate
        ``(document_id, revision_label)`` and leaves the document untouched; other integrity
        errors propagate.
        """
        ...


@dataclass(frozen=True)
class ReferenceRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    source_revision_id: uuid.UUID
    code: str
    code_normalized: str
    title: str
    category: str
    discipline: str | None
    owner_id: uuid.UUID
    effective_date: date | None
    state: str
    revision: int
    archive_reason: str | None
    created_by: uuid.UUID
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class ApprovalRecordRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    resource_id: uuid.UUID
    revision_id: uuid.UUID
    decision: str
    note: str | None
    actor_id: uuid.UUID
    created_at: datetime


@dataclass(frozen=True)
class ReferenceFilters:
    """Already-validated reference list filters; ``None`` means no filter."""

    q: str | None = None
    state: str | None = None
    discipline: str | None = None


class ReferenceCodeTaken(Exception):
    """An open or active reference in the project already uses the normalized code."""


class ModelIdentityTaken(Exception):
    """The tenant already has a binding for this identity kind and document key."""


@dataclass(frozen=True)
class ModelBindingRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    document_key: str
    identity_kind: str  # STANDALONE | CENTRAL | CLOUD (SESSION_ONLY is never stored)
    lineage_id: uuid.UUID
    display_name: str
    discipline: str | None
    state: str  # only CLOSED is stored; runtime states are overlaid by callers
    revision: int
    bound_by_user_id: uuid.UUID
    bound_by_device_id: uuid.UUID
    created_at: datetime


type JsonValue = bool | int | float | str | list[JsonValue] | dict[str, JsonValue] | None
type JsonObject = dict[str, JsonValue]


@dataclass(frozen=True)
class ViewpointRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    image_revision_id: uuid.UUID
    image_sha256: str
    captured_at: datetime
    source_kind: str  # REVIT_CAPTURE | DOCUMENT_CROP | MANUAL_UPLOAD
    target: JsonObject  # the posted object, stored and returned verbatim
    binding_id: uuid.UUID
    created_by: uuid.UUID
    created_at: datetime


@dataclass(frozen=True)
class ModelSnapshotRow:
    id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    binding_id: uuid.UUID
    session_id: uuid.UUID
    document_key: str
    revit_build: str
    epoch_start: int
    epoch_end: int
    scope_hash: str
    scope: JsonValue
    fields: JsonValue
    state: str  # RECEIVING | COMPLETE | PARTIAL
    declared_state: str  # COMPLETE | PARTIAL, as declared at create time
    coverage: JsonValue
    element_count: int
    page_count: int
    content_sha256: str | None
    created_at: datetime
    completed_at: datetime | None
    created_by: uuid.UUID


@dataclass(frozen=True)
class ModelSnapshotPageRow:
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    snapshot_id: uuid.UUID
    page_index: int
    elements: JsonValue
    element_count: int
    body_sha256: str


@dataclass(frozen=True)
class RulesetVersionRow:
    id: uuid.UUID
    ruleset_id: str
    version: int
    title: str
    source: str
    rules: list[dict[str, object]]
    created_at: datetime


@dataclass(frozen=True)
class RulesetVersionPage:
    rows: tuple[RulesetVersionRow, ...]
    next_position: tuple[datetime, uuid.UUID] | None  # (created_at, id) of the last row


class RulesetVersionRepository(Protocol):
    def list(self, after: tuple[datetime, uuid.UUID] | None, limit: int) -> RulesetVersionPage:
        """System rulesets newest first by ``(created_at, id)`` DESC, at most ``limit`` rows."""
        ...

    def get(self, ruleset_version_id: uuid.UUID) -> RulesetVersionRow | None: ...


@dataclass(frozen=True)
class CheckRunRow:
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    id: uuid.UUID  # also the id of the job that executes the run
    snapshot_id: uuid.UUID
    ruleset_version_id: uuid.UUID
    scope_hash: str
    coverage: JsonValue  # results: null until set_results
    rule_summaries: JsonValue
    finding_count: int | None
    created_at: datetime
    created_by: uuid.UUID
    completed_at: datetime | None


@dataclass(frozen=True)
class CheckRunWithState:
    run: CheckRunRow
    state: str  # the job state


@dataclass(frozen=True)
class CheckFindingRow:
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    run_id: uuid.UUID
    ordinal: int
    id: uuid.UUID
    rule_version_id: uuid.UUID
    rule_id: str
    rule_version: int
    status: str  # FAIL | NOT_EVALUATED
    severity: str
    element_unique_id: str
    document_key: str
    actual: JsonValue
    expected: str
    reason: str | None
    related_unique_ids: JsonValue
    fingerprint: str  # server-internal; never exposed in a DTO


@dataclass(frozen=True)
class FindingIssueLink:
    issue_id: uuid.UUID
    status: str


@dataclass(frozen=True)
class FindingContext:
    """A finding with its run's snapshot and that snapshot's binding."""

    finding: CheckFindingRow
    snapshot_id: uuid.UUID
    binding_id: uuid.UUID


class CheckRunRepository(Protocol):
    def get_finding_by_id(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, finding_id: uuid.UUID
    ) -> FindingContext | None:
        """The finding in this tenant and project with its run snapshot and binding."""
        ...

    def insert_run(self, row: CheckRunRow) -> None: ...

    def get_run(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, run_id: uuid.UUID
    ) -> CheckRunWithState | None:
        """The run joined with its job's ``state``."""
        ...

    def lock_run(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, run_id: uuid.UUID
    ) -> CheckRunRow | None: ...

    def list_runs(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        snapshot_id: uuid.UUID | None,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[CheckRunWithState]:
        """Newest first by ``(created_at, id)`` DESC, strictly after the keyset position."""
        ...

    def insert_findings_bulk(self, rows: Sequence[CheckFindingRow]) -> None:
        """Batched insert; rows whose primary key already exists are skipped (retry-safe)."""
        ...

    def set_results(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        run_id: uuid.UUID,
        coverage: JsonValue,
        rule_summaries: JsonValue,
        finding_count: int,
        completed_at: datetime,
    ) -> bool:
        """Write the results once; False (nothing written) when the run is already completed."""
        ...

    def list_findings(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        run_id: uuid.UUID,
        after_ordinal: int | None,
        limit: int,
        status: str | None = None,
        q: str | None = None,
    ) -> list[CheckFindingRow]:
        """By ordinal ascending; ``q`` is a literal substring of element_unique_id or rule_id."""
        ...

    def latest_terminal_run(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        binding_id: uuid.UUID,
        after: tuple[datetime, uuid.UUID],
    ) -> CheckRunWithState | None:
        """Newest SUCCEEDED/PARTIAL run of a snapshot of the binding created strictly after the
        ``(created_at, id)`` position; one statement."""
        ...

    def get_finding_by_fingerprint(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, run_id: uuid.UUID, fingerprint: str
    ) -> CheckFindingRow | None:
        """The run's finding with this fingerprint (lowest ordinal); one statement."""
        ...

    def issue_links(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, fingerprints: Sequence[str]
    ) -> dict[str, FindingIssueLink]:
        """One query: per fingerprint the newest non-CLOSED issue, else the newest CLOSED one."""
        ...


class ModelSnapshotRepository(Protocol):
    def insert(self, row: ModelSnapshotRow) -> None: ...

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> ModelSnapshotRow | None: ...

    def lock_for_update(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> ModelSnapshotRow | None: ...

    def lock_shared(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> ModelSnapshotRow | None:
        """Read the snapshot ``FOR SHARE``: it cannot be sealed or deleted until commit."""
        ...

    def get_page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        snapshot_id: uuid.UUID,
        page_index: int,
    ) -> ModelSnapshotPageRow | None: ...

    def insert_page(self, row: ModelSnapshotPageRow) -> None: ...

    def page_summary(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> tuple[int, int]:
        """Return ``(page count, sum of page element counts)``."""
        ...

    def iter_pages(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
    ) -> Iterator[ModelSnapshotPageRow]:
        """Yield pages ordered by ``page_index``, one at a time."""
        ...

    def complete(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        snapshot_id: uuid.UUID,
        state: str,
        content_sha256: str,
        completed_at: datetime,
    ) -> None: ...

    def delete_receiving_older_than(self, cutoff: datetime, limit: int) -> int:
        """Delete up to ``limit`` RECEIVING rows created before ``cutoff``; skip locked rows."""
        ...


class ViewpointRepository(Protocol):
    """Append-only: there is deliberately no update or delete."""

    def insert(self, row: ViewpointRow) -> None: ...

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, viewpoint_id: uuid.UUID
    ) -> ViewpointRow | None: ...


class ModelBindingRepository(Protocol):
    def insert(self, row: ModelBindingRow) -> None:
        """Raises ``ModelIdentityTaken`` on a duplicate (tenant, identity_kind, document_key)."""
        ...

    def find_by_identity(
        self, tenant_id: uuid.UUID, identity_kind: str, document_key: str
    ) -> ModelBindingRow | None:
        """Exact byte-for-byte match; no normalisation or case folding."""
        ...

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, binding_id: uuid.UUID
    ) -> ModelBindingRow | None:
        """The binding of this project, locked ``FOR SHARE``; ``None`` otherwise."""
        ...

    def list_page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        *,
        q: str | None,
        status: str | None,
        discipline: str | None,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[ModelBindingRow]:
        """Newest first by (created_at, id); returns up to ``limit + 1`` rows."""
        ...


@dataclass(frozen=True)
class FamilyTypeRow:
    id: uuid.UUID
    name: str


@dataclass(frozen=True)
class FamilyRow:
    id: uuid.UUID  # the revisionId
    tenant_id: uuid.UUID
    family_id: uuid.UUID
    catalog_id: uuid.UUID
    name: str
    category: str
    discipline: str | None
    qa_state: str  # PENDING | APPROVED | REJECTED
    revit_major: int
    is_current: bool
    revision: int
    created_at: datetime
    types: tuple[FamilyTypeRow, ...]


@dataclass(frozen=True)
class FamilyFilters:
    q: str | None = None
    status: str | None = None
    discipline: str | None = None
    catalog_id: uuid.UUID | None = None
    type_id: uuid.UUID | None = None


@dataclass(frozen=True)
class FamilyPage:
    rows: tuple[FamilyRow, ...]
    next_position: tuple[str, uuid.UUID] | None  # (lower(name), family_id) of the last row


class FamilyRepository(Protocol):
    def list_page(
        self,
        tenant_id: uuid.UUID,
        filters: FamilyFilters,
        after: tuple[str, uuid.UUID] | None,
        limit: int,
    ) -> FamilyPage:
        """Current revisions ordered by (lower(name), family_id), at most ``limit`` rows."""
        ...

    def current_sort_key(
        self, tenant_id: uuid.UUID, family_id: uuid.UUID
    ) -> tuple[str, uuid.UUID] | None:
        """``(lower(name), family_id)`` of the tenant's current revision, or None."""
        ...


@dataclass(frozen=True)
class DeviceRow:
    device_id: uuid.UUID
    tenant_id: uuid.UUID
    user_id: uuid.UUID
    status: str  # stored status: ACTIVE | REVOKED (EXPIRED is derived, never stored)
    hostname: str | None
    os_build: str | None
    agent_build_hash: str | None
    adapter_lanes: tuple[str, ...]
    credential_hash: bytes | None
    credential_expires_at: datetime | None
    enrolled_at: datetime
    last_seen: datetime
    revoked_at: datetime | None
    revision: int


@dataclass(frozen=True)
class ProviderCredentialRow:
    """A vault row without its ciphertext and nonce; only ``reveal`` reads those."""

    id: uuid.UUID
    tenant_id: uuid.UUID
    provider_kind: str
    key_id: str
    created_at: datetime
    created_by: uuid.UUID
    deleted_at: datetime | None
    settings_scope_id: uuid.UUID | None


class ProviderCredentialRepository(Protocol):
    def insert(
        self,
        tenant_id: uuid.UUID,
        provider_kind: str,
        api_key: str,
        created_by: uuid.UUID,
        now: datetime,
    ) -> ProviderCredentialRow:
        """Encrypt and store; ``CredentialVaultUnavailable`` without a cipher."""
        ...

    def lock_many(
        self, tenant_id: uuid.UUID, ids: Sequence[uuid.UUID]
    ) -> list[ProviderCredentialRow]:
        """Rows of the tenant among ``ids`` in id order, ``FOR UPDATE``; others are absent."""
        ...

    def lock_many_shared(
        self, tenant_id: uuid.UUID, ids: Sequence[uuid.UUID]
    ) -> list[ProviderCredentialRow]:
        """Like ``lock_many`` but ``FOR SHARE``: readers do not block each other."""
        ...

    def attached(self, tenant_id: uuid.UUID, scope_id: uuid.UUID) -> list[ProviderCredentialRow]:
        """Non-deleted rows attached to the scope, ordered by id."""
        ...

    def attach(
        self, tenant_id: uuid.UUID, scope_id: uuid.UUID, ids: Sequence[uuid.UUID]
    ) -> None: ...

    def delete(self, tenant_id: uuid.UUID, ids: Sequence[uuid.UUID], now: datetime) -> None:
        """Wipe secret and attachment of live rows; already deleted rows are left as they are."""
        ...

    def reveal(self, tenant_id: uuid.UUID, credential_ref: str) -> tuple[str, str] | None:
        """``(provider_kind, api_key)`` of a live ref of the tenant, else ``None``."""
        ...


@dataclass(frozen=True)
class DeviceProfile:
    """Optional device facts to overwrite on re-enrol; ``None`` keeps the stored value."""

    hostname: str | None = None
    os_build: str | None = None
    agent_build_hash: str | None = None
    adapter_lanes: tuple[str, ...] | None = None


class DeviceRepository(Protocol):
    def insert_if_absent(self, row: DeviceRow) -> bool:
        """Insert unless ``device_id`` exists (any tenant); False means nothing changed."""
        ...

    def lock(self, device_id: uuid.UUID) -> DeviceRow | None:
        """``FOR UPDATE`` by id without tenant filter, so "foreign" differs from "unknown"."""
        ...

    def lock_in_tenant(self, tenant_id: uuid.UUID, device_id: uuid.UUID) -> DeviceRow | None: ...

    def replace_credential(
        self,
        tenant_id: uuid.UUID,
        device_id: uuid.UUID,
        credential_hash: bytes,
        expires_at: datetime,
        now: datetime,
        *,
        profile: DeviceProfile | None = None,
    ) -> None:
        """Swap the credential, bump ``revision``, move ``last_seen`` forward, apply profile."""
        ...

    def revoke(self, tenant_id: uuid.UUID, device_id: uuid.UUID, now: datetime) -> None: ...

    def authenticate_and_touch(
        self, credential_hash: bytes, now: datetime, *, allow_expired: bool
    ) -> DeviceRow | None:
        """Device behind an ACTIVE credential of an active user, touching ``last_seen``.

        An expired credential yields ``None`` unless ``allow_expired`` (then ``last_seen`` stays).
        """
        ...

    def list_page(
        self,
        tenant_id: uuid.UUID,
        user_id: uuid.UUID,
        status_filter: str | None,
        now: datetime,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[DeviceRow]: ...


class ReferencesRepository(Protocol):
    def insert(self, row: ReferenceRow) -> None:
        """Insert the reference.

        Raises ``ReferenceCodeTaken`` when the open-code or active-code partial unique index is
        violated; any other integrity error propagates.
        """
        ...

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, reference_id: uuid.UUID
    ) -> ReferenceRow | None: ...

    def lock(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, reference_id: uuid.UUID
    ) -> ReferenceRow | None:
        """``SELECT … FOR UPDATE``; ``None`` when absent or in another tenant/project."""
        ...

    def lock_active_by_code(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        code_normalized: str,
        exclude_id: uuid.UUID,
    ) -> ReferenceRow | None:
        """``FOR UPDATE`` the ``APPROVED_ACTIVE`` reference with the code, except ``exclude_id``."""
        ...

    def list(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        filters: ReferenceFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[ReferenceRow]:
        """Ascending ``(created_at, id)`` strictly after ``after``, at most ``limit``."""
        ...

    def set_state(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        reference_id: uuid.UUID,
        expected_revision: int,
        state: str,
        archive_reason: str | None = None,
    ) -> ReferenceRow | None:
        """Set the state, bump ``revision`` and ``updated_at``; ``None`` on a stale revision."""
        ...

    def append_approval(self, row: ApprovalRecordRow) -> None: ...


@dataclass(frozen=True)
class IssueFilters:
    """Already-validated issue list filters; ``overdue`` ``None`` means both."""

    q: str | None = None
    status: str | None = None
    assignee_id: uuid.UUID | None = None
    severity: str | None = None
    source_revision_id: uuid.UUID | None = None
    overdue: bool | None = None
    created_by: uuid.UUID | None = None
    awaiting_my_review: bool = False
    source_kind: str | None = None
    open: bool | None = None


@dataclass(frozen=True)
class IssueRow:
    """One ``issues`` row."""

    id: uuid.UUID
    project_id: uuid.UUID
    revision: int
    status: str
    title: str
    description: str
    severity: str
    assignee_id: uuid.UUID
    created_by: uuid.UUID | None
    due_date: date | None
    source_kind: str
    source_snapshot_id: uuid.UUID | None
    source_binding_id: uuid.UUID | None
    source_document_revision_id: uuid.UUID | None
    source_page_index: int | None
    viewpoint_id: uuid.UUID | None
    finding_id: uuid.UUID | None
    number: int
    created_at: datetime
    updated_at: datetime
    finding_fingerprint: str | None = None
    attachment_revision_ids: list[uuid.UUID] = field(default_factory=list)


@dataclass(frozen=True)
class IssueExportRow:
    """An issue joined with its assignee's display name and the shared overdue predicate."""

    issue: IssueRow
    assignee_name: str
    overdue: bool


@dataclass(frozen=True)
class IssueCommentRow:
    """One ``issue_comments`` row."""

    id: uuid.UUID
    issue_id: uuid.UUID
    author_id: uuid.UUID
    text: str
    attachment_revision_ids: list[uuid.UUID]
    created_at: datetime


@dataclass(frozen=True)
class IssueEventRow:
    """One ``issue_events`` row."""

    id: uuid.UUID
    issue_id: uuid.UUID
    at: datetime
    actor_id: uuid.UUID | None
    kind: str
    note: str
    from_status: str | None
    to_status: str | None
    previous_assignee_id: uuid.UUID | None
    new_assignee_id: uuid.UUID | None
    changed_fields: list[str]
    evidence_revision_ids: list[uuid.UUID]
    repair_revision_id: uuid.UUID | None


@dataclass(frozen=True)
class IssueCounts:
    open: int
    assigned_to_me: int
    awaiting_my_review: int
    overdue: int


class IssueEventRepository(Protocol):
    """Append-only: there is deliberately no way to change or remove a row."""

    def append(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        *,
        actor_id: uuid.UUID | None,
        kind: str,
        note: str = "",
        from_status: str | None = None,
        to_status: str | None = None,
        previous_assignee_id: uuid.UUID | None = None,
        new_assignee_id: uuid.UUID | None = None,
        changed_fields: Sequence[str] = (),
        evidence_revision_ids: Sequence[uuid.UUID] = (),
        repair_revision_id: uuid.UUID | None = None,
    ) -> None: ...

    def page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[IssueEventRow]:
        """Oldest first by ``(at, id)``, strictly after the keyset position."""
        ...


class IssueRepository(Protocol):
    def find_open_by_fingerprint(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, fingerprint: str
    ) -> IssueRow | None:
        """The newest non-CLOSED issue (``created_at``, then ``id`` DESC) with this fingerprint."""
        ...

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, issue_id: uuid.UUID
    ) -> IssueRow | None:
        """The issue if it belongs to this tenant and project, else None."""
        ...

    def list(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        filters: IssueFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
        now: datetime,
        caller_id: uuid.UUID,
        can_verify: bool,
    ) -> list[IssueRow]:
        """Newest first (``created_at DESC, id DESC``) after the keyset position.

        ``now`` is the instant "today" is derived from, in the project's timezone.
        """
        ...

    def counts(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        now: datetime,
        caller_id: uuid.UUID,
        can_verify: bool,
        filters: IssueFilters | None = None,
    ) -> IssueCounts:
        """The four metric-card counts from one statement over the shared predicates.

        ``filters`` (sourceKind, open) narrow every count.
        """
        ...

    def export(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        filters: IssueFilters,
        limit: int,
        now: datetime,
        caller_id: uuid.UUID,
        can_verify: bool,
    ) -> Sequence[IssueExportRow]:
        """Same filters and order as ``list`` (newest first), first ``limit`` rows."""
        ...

    def lock_for_update(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, issue_id: uuid.UUID
    ) -> IssueRow | None:
        """Lock the issue row ``FOR UPDATE``; None if it is not in this project."""
        ...

    def apply_transition(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        *,
        status: str,
        assignee_id: uuid.UUID | None,
    ) -> IssueRow:
        """Set ``status`` (and ``assignee_id`` when not None), bump ``revision``, stamp
        ``updated_at``; return the stored row. The row must already be locked."""
        ...

    def apply_update(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        changes: Mapping[str, object],
        now: datetime,
    ) -> IssueRow:
        """Set the changed ``title``/``description``/``severity``/``dueDate`` keys (``dueDate``
        a ``date`` or None), bump ``revision``, set ``updated_at = now``; return the stored
        row. The row must already be locked."""
        ...

    def insert(
        self,
        issue_id: uuid.UUID,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        *,
        title: str,
        description: str,
        severity: str,
        assignee_id: uuid.UUID,
        created_by: uuid.UUID,
        due_date: date | None,
        source_kind: str,
        source_binding_id: uuid.UUID | None = None,
        viewpoint_id: uuid.UUID | None = None,
        finding_fingerprint: str | None = None,
        finding_id: uuid.UUID | None = None,
        source_snapshot_id: uuid.UUID | None = None,
        attachment_revision_ids: Sequence[uuid.UUID] = (),
    ) -> IssueRow:
        """Insert an ``OPEN`` revision-1 issue and return the stored row."""
        ...

    def lock_for_share(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, issue_id: uuid.UUID
    ) -> IssueRow | None:
        """Lock the issue row ``FOR SHARE``; None if it is not in this project."""
        ...

    def insert_comment(
        self,
        comment_id: uuid.UUID,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        *,
        author_id: uuid.UUID,
        text: str,
        attachment_revision_ids: Sequence[uuid.UUID],
    ) -> IssueCommentRow:
        """Insert an immutable comment and return the stored row."""
        ...


class UnitOfWork(Protocol):
    """One transaction. A clean exit commits; an exception rolls back. Nesting is an error."""

    @property
    def jobs(self) -> JobRepository: ...

    @property
    def outbox(self) -> OutboxRepository: ...

    @property
    def idempotency(self) -> IdempotencyRepository: ...

    @property
    def leases(self) -> LeaseRepository: ...

    @property
    def sweeps(self) -> SweepRepository: ...

    @property
    def diagnostics(self) -> DiagnosticsRepository: ...

    @property
    def results(self) -> ResultRepository: ...

    @property
    def scopes(self) -> ScopeRepository: ...

    @property
    def events(self) -> EventRepository: ...

    @property
    def audit(self) -> AuditRepository: ...

    @property
    def members(self) -> MemberRepository: ...

    @property
    def projects(self) -> ProjectRepository: ...

    @property
    def project_config(self) -> ProjectConfigRepository: ...

    @property
    def basis(self) -> BasisRepository: ...

    @property
    def notifications(self) -> NotificationRepository: ...

    @property
    def issues(self) -> IssueRepository: ...

    @property
    def issue_events(self) -> IssueEventRepository: ...

    @property
    def settings_scopes(self) -> SettingsScopeRepository: ...

    @property
    def sources(self) -> SourcesRepository: ...

    @property
    def documents(self) -> DocumentsRepository: ...

    @property
    def references(self) -> ReferencesRepository: ...

    @property
    def devices(self) -> DeviceRepository: ...

    @property
    def model_bindings(self) -> ModelBindingRepository: ...

    @property
    def viewpoints(self) -> ViewpointRepository: ...

    @property
    def model_snapshots(self) -> ModelSnapshotRepository: ...

    @property
    def check_runs(self) -> CheckRunRepository: ...

    @property
    def ruleset_versions(self) -> RulesetVersionRepository: ...

    @property
    def families(self) -> FamilyRepository: ...

    @property
    def provider_credentials(self) -> ProviderCredentialRepository: ...

    @property
    def open_work(self) -> OpenWorkCheck: ...

    def __enter__(self) -> Self: ...

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None: ...

    def rollback(self) -> None:
        """Discard all writes and end the transaction; further repository use is an error."""
        ...


PublicKey = RSAPublicKey | EllipticCurvePublicKey


class SigningKeysUnavailable(Exception):
    """The identity provider's signing keys could not be obtained (network, TLS, bad document)."""


class SigningKeySource(Protocol):
    """Public keys that verify access tokens, looked up by the JWS ``kid`` header."""

    def get_key(self, kid: str) -> PublicKey | None:
        """Key for ``kid`` or ``None`` if unknown; ``SigningKeysUnavailable`` if the IdP fails."""
        ...


class CredentialDecryptError(Exception):
    """A stored credential failed authentication (wrong key, nonce, AAD or tampered bytes)."""


class CredentialCipher(Protocol):
    """Authenticated encryption of provider credentials under the server key-encryption key."""

    key_id: str

    def encrypt(self, plaintext: str, aad: bytes) -> tuple[bytes, bytes]:
        """``(ciphertext, nonce)`` with a fresh nonce per call."""
        ...

    def decrypt(self, ciphertext: bytes, nonce: bytes, aad: bytes) -> str:
        """Plaintext; ``CredentialDecryptError`` if authentication fails."""
        ...

    def fingerprint(self, plaintext: str) -> str:
        """Lowercase hex keyed HMAC-SHA256 of the plaintext, for idempotency hashing only."""
        ...


class CredentialVaultUnavailable(Exception):
    """No key-encryption key is configured, so credentials can be neither stored nor revealed."""


SYNTHETIC_PROMPT = "Reply with the single word OK."


@dataclass(frozen=True)
class ProbeOutcome:
    """Result of one provider probe; carries no provider text, only status-derived fields."""

    state: Literal["READY", "FAILED"]
    error_code: str | None = None
    retryable: bool | None = None
    http_status: int | None = None  # only for PROVIDER_REJECTED


class ProviderProbe(Protocol):
    """Sends one synthetic request to the tenant's AI provider and maps the status code."""

    def probe(
        self, provider_kind: str, base_url: str | None, model: str, api_key: str
    ) -> ProbeOutcome:
        """Never raises for provider outcomes; unknown ``provider_kind`` raises ``ValueError``."""
        ...

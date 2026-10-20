import uuid

import pytest
from sqlalchemy import Engine
from sqlalchemy.exc import InvalidRequestError

from nanobim_backend.domain.jobs import JobSpec, RetryClass
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork


def test_enter_starts_transaction_and_exit_closes_session(db_engine: Engine) -> None:
    uow = SqlUnitOfWork(db_engine)
    with uow:
        assert uow.session.in_transaction()
    with pytest.raises(RuntimeError, match="not active"):
        _ = uow.session


def test_rollback_ends_transaction_and_unit_of_work_can_be_reused(db_engine: Engine) -> None:
    uow = SqlUnitOfWork(db_engine)
    tenant, project, actor, correlation, job_id = (uuid.uuid4() for _ in range(5))
    spec = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)
    with uow:
        jobs = uow.jobs
        jobs.insert_job(job_id, tenant, project, actor, spec, correlation)
        uow.rollback()
        # A rollback must not allow a second transaction to commit partial work.
        with pytest.raises(InvalidRequestError):
            jobs.insert_job(job_id, tenant, project, actor, spec, correlation)
    with pytest.raises(InvalidRequestError):
        jobs.get_job(tenant, project, job_id)
    with uow:
        assert uow.jobs.get_job(tenant, project, job_id) is None
        uow.jobs.insert_job(job_id, tenant, project, actor, spec, correlation)
    with SqlUnitOfWork(db_engine) as reader:
        assert reader.jobs.get_job(tenant, project, job_id) is not None

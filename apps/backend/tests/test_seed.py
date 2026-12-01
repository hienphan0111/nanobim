import json
import threading
import uuid
from pathlib import Path
from typing import Any

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError
from sqlalchemy import Engine, text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import FamilyFilters
from nanobim_backend.infra import seed
from nanobim_backend.infra.families_repo import SqlFamilyRepository
from tests.test_scopes_repo import _tenant

ISSUER = "https://localhost:8443/realms/nanobim-dev"


def _run(db_url: str, monkeypatch: pytest.MonkeyPatch, *argv: str) -> int:
    monkeypatch.setenv("NANOBIM_DATABASE_URL", db_url)
    for key, value in {
        "NANOBIM_OBJECT_STORE_ENDPOINT": "http://rustfs:9000",
        "NANOBIM_OBJECT_STORE_BUCKET": "b",
        "NANOBIM_OIDC_ISSUER": ISSUER,
        "NANOBIM_OIDC_AUDIENCE": "a",
        "NANOBIM_CURSOR_SECRET": "x" * 32,
    }.items():
        monkeypatch.setenv(key, value)
    return seed.main(list(argv))


def _count(engine: Engine) -> int:
    with engine.connect() as conn:
        return int(conn.execute(text("SELECT count(*) FROM tenants")).scalar_one())


def test_seed_twice_prints_same_id_and_keeps_name(
    db_url: str,
    db_engine: Engine,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert _run(db_url, monkeypatch, "seed-tenant", "--issuer", ISSUER, "--name", "Dev") == 0
    first = capsys.readouterr().out.strip()
    assert _run(db_url, monkeypatch, "seed-tenant", "--issuer", ISSUER, "--name", "Other") == 0
    second = capsys.readouterr().out.strip()
    assert uuid.UUID(first) == uuid.UUID(second)
    assert _count(db_engine) == 1
    with db_engine.connect() as conn:
        assert conn.execute(text("SELECT name FROM tenants")).scalar_one() == "Dev"


def test_concurrent_seeds_leave_one_row(
    db_url: str, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    results: list[uuid.UUID] = []
    errors: list[BaseException] = []
    barrier = threading.Barrier(4)

    def work() -> None:
        try:
            barrier.wait()
            results.append(seed.seed_tenant(db_url, ISSUER, None))
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=work) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    assert len(set(results)) == 1
    assert _count(db_engine) == 1


@pytest.mark.parametrize(
    "issuer",
    [
        "http://localhost:8443/realms/x",
        "/realms/x",
        "realms/x",
        "https://",
        "https://localhost:8443/realms/x/",
        "https://localhost:8443/realms/x ",
        "https://local host/realms/x",
        "https://localhost:8443/realms/x\ny",
        "https://localhost:8443/realms/x\ty",
        "https://localhost:8443/realms/x\x00y",
        "https://localhost:8443/realms/x\x7fy",
    ],
)
def test_invalid_issuer_exits_2_and_writes_nothing(
    issuer: str,
    db_url: str,
    db_engine: Engine,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert _run(db_url, monkeypatch, "seed-tenant", "--issuer", issuer) == 2
    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err
    assert _count(db_engine) == 0


def test_missing_issuer_exits_2(db_url: str, monkeypatch: pytest.MonkeyPatch) -> None:
    assert _run(db_url, monkeypatch, "seed-tenant") == 2
    assert _run(db_url, monkeypatch, "nope") == 2


# --- seed-families -----------------------------------------------------------------------------

SAMPLE = Path(__file__).resolve().parents[3] / "deploy" / "seed" / "families.sample.json"


def _record(**over: Any) -> dict[str, Any]:
    rec: dict[str, Any] = {
        "familyId": str(uuid.uuid4()),
        "revisionId": str(uuid.uuid4()),
        "catalogId": str(uuid.uuid4()),
        "name": "Door",
        "category": "Doors",
        "discipline": None,
        "qaState": "APPROVED",
        "revitMajor": 2024,
        "isCurrent": True,
        "types": [{"id": str(uuid.uuid4()), "name": "900 x 2100mm"}],
    }
    rec.update(over)
    return rec


def _file(tmp_path: Path, content: object) -> str:
    path = tmp_path / "families.json"
    path.write_text(content if isinstance(content, str) else json.dumps(content), encoding="utf-8")
    return str(path)


def _fam_counts(engine: Engine) -> tuple[int, int]:
    with engine.connect() as conn:
        revs = int(conn.execute(text("SELECT count(*) FROM family_revisions")).scalar_one())
        types = int(conn.execute(text("SELECT count(*) FROM family_types")).scalar_one())
    return revs, types


def _seed_families(
    db_url: str, monkeypatch: pytest.MonkeyPatch, path: str, issuer: str = ISSUER
) -> int:
    return _run(db_url, monkeypatch, "seed-families", "--issuer", issuer, "--file", path)


@pytest.fixture
def tenant(db_url: str, db_engine: Engine, monkeypatch: pytest.MonkeyPatch) -> uuid.UUID:
    assert _run(db_url, monkeypatch, "seed-tenant", "--issuer", ISSUER) == 0
    with db_engine.connect() as conn:
        return uuid.UUID(str(conn.execute(text("SELECT id FROM tenants")).scalar_one()))


def test_sample_loads_and_lists_only_current(
    db_url: str,
    db_engine: Engine,
    tenant: uuid.UUID,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    records = json.loads(SAMPLE.read_text(encoding="utf-8"))
    assert _seed_families(db_url, monkeypatch, str(SAMPLE)) == 0
    assert "inserted" in capsys.readouterr().out
    assert _fam_counts(db_engine)[0] == len(records)
    with Session(db_engine) as session:
        page = SqlFamilyRepository(session).list_page(tenant, FamilyFilters(), None, 100)
    current = [r for r in records if r["isCurrent"]]
    assert len(page.rows) == len(current) >= 12
    assert all(row.is_current for row in page.rows)
    shared = [row.name for row in page.rows if any(t.name == "900 x 2100mm" for t in row.types)]
    assert len(shared) == 2


def test_rerun_keeps_counts(
    db_url: str, db_engine: Engine, tenant: uuid.UUID, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert _seed_families(db_url, monkeypatch, str(SAMPLE)) == 0
    first = _fam_counts(db_engine)
    assert _seed_families(db_url, monkeypatch, str(SAMPLE)) == 0
    assert _fam_counts(db_engine) == first


def _third_2019() -> list[dict[str, Any]]:
    return [_record(), _record(), _record(revitMajor=2019)]


def _dup_type() -> list[dict[str, Any]]:
    tid = str(uuid.uuid4())
    return [
        _record(types=[{"id": tid, "name": "a"}]),
        _record(types=[{"id": tid, "name": "b"}]),
    ]


def _two_current() -> list[dict[str, Any]]:
    fid = str(uuid.uuid4())
    return [_record(familyId=fid), _record(familyId=fid)]


def _missing_category() -> list[dict[str, Any]]:
    rec = _record()
    del rec["category"]
    return [rec]


@pytest.mark.parametrize(
    ("content", "needle"),
    [
        (_third_2019(), "[2].revitMajor"),
        ([_record(qaState="DRAFT")], "[0].qaState"),
        (_missing_category(), "[0].category"),
        (_dup_type(), "[1].types[0].id"),
        (_two_current(), "[1].isCurrent"),
        ({"a": 1}, "array"),
        ("{not json", "JSON"),
        ([_record(revitMajor=True)], "revitMajor"),
        ([_record(isCurrent="yes")], "isCurrent"),
        ([_record(name="")], "name"),
        ([_record(familyId="nope")], "familyId"),
        ([_record(extra=1)], "extra"),
        (["x"], "[0]"),
    ],
)
def test_invalid_file_exits_2_and_writes_nothing(
    db_url: str,
    db_engine: Engine,
    tenant: uuid.UUID,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
    content: object,
    needle: str,
) -> None:
    assert _seed_families(db_url, monkeypatch, _file(tmp_path, content)) == 2
    assert needle in capsys.readouterr().err
    assert _fam_counts(db_engine) == (0, 0)


def test_duplicate_revision_id_is_refused(
    db_url: str,
    db_engine: Engine,
    tenant: uuid.UUID,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    rid = str(uuid.uuid4())
    content = [_record(revisionId=rid), _record(revisionId=rid)]
    assert _seed_families(db_url, monkeypatch, _file(tmp_path, content)) == 2
    assert _fam_counts(db_engine) == (0, 0)


@pytest.mark.parametrize("duplicate", ["revisionId", "typeId", "isCurrent"])
def test_earlier_duplicate_is_reported_before_later_invalid_record(
    db_url: str,
    db_engine: Engine,
    tenant: uuid.UUID,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
    duplicate: str,
) -> None:
    first, second = _record(), _record()
    field = duplicate
    if duplicate == "typeId":
        second["types"] = first["types"]
        field = "types[0].id"
    elif duplicate == "isCurrent":
        second["familyId"] = first["familyId"]
    else:
        second["revisionId"] = first["revisionId"]
    content = [first, second, _record(revitMajor=2019)]
    assert _seed_families(db_url, monkeypatch, _file(tmp_path, content)) == 2
    assert f"[1].{field}:" in capsys.readouterr().err
    assert _fam_counts(db_engine) == (0, 0)


@pytest.mark.parametrize(
    "issuer", ["https://other.example/realms/x", "https://localhost:8443/realms/nanobim-dev/"]
)
def test_bad_issuer_writes_nothing(
    db_url: str,
    db_engine: Engine,
    tenant: uuid.UUID,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    issuer: str,
) -> None:
    path = _file(tmp_path, [_record()])
    assert _seed_families(db_url, monkeypatch, path, issuer) == 2
    assert _fam_counts(db_engine) == (0, 0)


def test_missing_tenant_says_run_seed_tenant(
    db_url: str,
    db_engine: Engine,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    assert _seed_families(db_url, monkeypatch, _file(tmp_path, [_record()])) == 2
    assert "seed-tenant" in capsys.readouterr().err
    assert _fam_counts(db_engine) == (0, 0)


def test_conflicting_current_revision_rolls_back(
    db_url: str,
    db_engine: Engine,
    tenant: uuid.UUID,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    fid = str(uuid.uuid4())
    assert _seed_families(db_url, monkeypatch, _file(tmp_path, [_record(familyId=fid)])) == 0
    content = [_record(), _record(familyId=fid)]
    assert _seed_families(db_url, monkeypatch, _file(tmp_path, content)) == 1
    assert _fam_counts(db_engine) == (1, 1)


def test_existing_id_with_different_content_is_untouched(
    db_url: str,
    db_engine: Engine,
    tenant: uuid.UUID,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    rec = _record()
    assert _seed_families(db_url, monkeypatch, _file(tmp_path, [rec])) == 0
    assert _seed_families(db_url, monkeypatch, _file(tmp_path, [{**rec, "name": "Changed"}])) == 0
    with db_engine.connect() as conn:
        assert conn.execute(text("SELECT name FROM family_revisions")).scalar_one() == "Door"


def test_revision_owned_by_other_tenant_is_skipped_with_its_types(
    db_url: str,
    db_engine: Engine,
    tenant: uuid.UUID,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    other = _tenant(db_engine, "https://other.example/realms/x")
    rec = _record()
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO family_revisions (tenant_id, id, family_id, catalog_id, name, "
                "category, qa_state, revit_major, is_current) VALUES "
                "(:t, :id, :f, :c, 'X', 'Y', 'APPROVED', 2024, true)"
            ),
            {"t": other, "id": rec["revisionId"], "f": rec["familyId"], "c": rec["catalogId"]},
        )
    assert _seed_families(db_url, monkeypatch, _file(tmp_path, [rec])) == 0
    assert _fam_counts(db_engine) == (1, 0)


class _StubClient:
    def __init__(
        self,
        existing: bool,
        error: Exception | None = None,
        create_error: Exception | None = None,
    ) -> None:
        self.existing = existing
        self.error = error
        self.create_error = create_error
        self.created: list[str] = []

    def head_bucket(self, Bucket: str) -> None:
        if self.error:
            raise self.error
        if not self.existing:
            raise ClientError({"Error": {"Code": "404", "Message": "x"}}, "HeadBucket")

    def create_bucket(self, Bucket: str) -> None:
        if self.create_error:
            raise self.create_error
        self.created.append(Bucket)


def _bucket_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in {
        "NANOBIM_DATABASE_URL": "postgresql+psycopg://u:p@h/d",
        "NANOBIM_OBJECT_STORE_ENDPOINT": "http://rustfs:9000",
        "NANOBIM_OBJECT_STORE_BUCKET": "nanobim-dev",
        "NANOBIM_OIDC_ISSUER": ISSUER,
        "NANOBIM_OIDC_AUDIENCE": "a",
        "NANOBIM_CURSOR_SECRET": "x" * 32,
    }.items():
        monkeypatch.setenv(key, value)


def test_ensure_bucket_creates_missing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _bucket_env(monkeypatch)
    client = _StubClient(existing=False)
    assert seed._ensure_bucket_main(client) == 0
    assert client.created == ["nanobim-dev"]
    assert "created" in capsys.readouterr().out


def test_ensure_bucket_existing_is_noop(monkeypatch: pytest.MonkeyPatch) -> None:
    _bucket_env(monkeypatch)
    client = _StubClient(existing=True)
    assert seed._ensure_bucket_main(client) == 0
    assert client.created == []


def test_ensure_bucket_unreachable_fails_on_stderr(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _bucket_env(monkeypatch)
    client = _StubClient(
        existing=False, error=EndpointConnectionError(endpoint_url="http://rustfs:9000")
    )
    assert seed._ensure_bucket_main(client) == 1
    assert "ensure-bucket" in capsys.readouterr().err
    assert client.created == []


def test_ensure_bucket_lost_create_race_is_success(monkeypatch: pytest.MonkeyPatch) -> None:
    _bucket_env(monkeypatch)
    raced = ClientError({"Error": {"Code": "BucketAlreadyOwnedByYou", "Message": "x"}}, "Create")
    assert seed._ensure_bucket_main(_StubClient(existing=False, create_error=raced)) == 0


def test_ensure_bucket_refused_request_fails_on_stderr(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _bucket_env(monkeypatch)
    denied = ClientError({"Error": {"Code": "403", "Message": "Forbidden"}}, "HeadBucket")
    client = _StubClient(existing=False, error=denied)
    assert seed._ensure_bucket_main(client) == 1
    assert "ensure-bucket" in capsys.readouterr().err
    assert client.created == []


def test_ensure_bucket_takes_no_arguments(capsys: pytest.CaptureFixture[str]) -> None:
    assert seed.main(["ensure-bucket", "extra"]) == 2
    assert "ensure-bucket" in capsys.readouterr().err

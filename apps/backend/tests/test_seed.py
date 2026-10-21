import threading
import uuid

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.infra import seed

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

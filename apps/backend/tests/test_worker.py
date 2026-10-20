import subprocess
import sys

import pytest

from nanobim_backend.worker.__main__ import main


def test_check_exits_zero(env: dict[str, str], monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    assert main(["--check"]) == 0


def test_check_fails_without_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("NANOBIM_DATABASE_URL", raising=False)
    assert main(["--check"]) == 2


def test_module_invocation(env: dict[str, str]) -> None:
    result = subprocess.run(
        [sys.executable, "-m", "nanobim_backend.worker", "--check"],
        env=env,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0

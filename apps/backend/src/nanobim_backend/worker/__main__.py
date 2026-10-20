"""Worker entry point. The job runner arrives later; ``--check`` only validates settings."""

import argparse
import sys
from collections.abc import Sequence

from nanobim_backend.infra.config import ConfigError, Settings


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nanobim_backend.worker")
    parser.add_argument("--check", action="store_true", help="load settings and exit")
    args = parser.parse_args(argv)
    try:
        Settings.from_env()
    except ConfigError as exc:
        print(f"configuration error: {exc}", file=sys.stderr)
        return 2
    if args.check:
        return 0
    print("worker runner is not implemented yet; use --check", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())

"""Child process entry point: ``python -I -m nanobim_backend.infra.pdf_child PATH MAX_PAGES``.

Prints ``{"pages": [...]}`` or ``{"failure": CODE}`` and nothing else; parser diagnostics are
silenced so no document content reaches a log (SEC-10).
"""

from __future__ import annotations

import json
import logging
import resource
import sys
import warnings

MEMORY_LIMIT_BYTES = 512 * 1024 * 1024
CPU_LIMIT_SECONDS = 20


def main(argv: list[str]) -> int:
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY_LIMIT_BYTES, MEMORY_LIMIT_BYTES))
    resource.setrlimit(resource.RLIMIT_CPU, (CPU_LIMIT_SECONDS, CPU_LIMIT_SECONDS))
    warnings.simplefilter("ignore")
    logging.disable(logging.CRITICAL)
    pypdf_log = logging.getLogger("pypdf")
    pypdf_log.setLevel(logging.CRITICAL)
    pypdf_log.propagate = False
    from nanobim_backend.app.source_scan import PdfFailure
    from nanobim_backend.infra.pdf_inspector import parse_pdf

    with open(argv[1], "rb") as fileobj:
        result = parse_pdf(fileobj, int(argv[2]))
    if isinstance(result, PdfFailure):
        out: dict[str, object] = {"failure": result.reason_code}
    else:
        out = result.to_json()
    sys.stdout.write(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

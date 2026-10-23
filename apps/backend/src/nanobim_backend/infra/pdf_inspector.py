"""PDF page manifest with pypdf: only page boxes and ``/Rotate`` are read.

Nothing is rendered or executed: no JavaScript, action or embedded file is touched.
``PypdfInspector`` parses in a child process (``python -I -m ...pdf_child``) with address-space
and CPU rlimits and a wall-clock timeout; the child gets a file path and prints only the
manifest or a reason code. ``parse_pdf`` is the in-process parser the child runs.
"""

from __future__ import annotations

import json
import logging
import shutil
import subprocess
import sys
import tempfile
from typing import BinaryIO, cast

from pypdf import PageObject, PdfReader
from pypdf.constants import PageAttributes as PA
from pypdf.errors import PyPdfError
from pypdf.generic import DictionaryObject, RectangleObject

from nanobim_backend.app.source_scan import (
    PDF_ENCRYPTED,
    PDF_PARSE_TIMEOUT,
    PDF_TOO_MANY_PAGES,
    PDF_UNREADABLE,
    PdfFailure,
    PdfManifest,
)

READY = "READY"
FAILED = "FAILED"


def _size(box: RectangleObject) -> tuple[float, float]:
    left, bottom, right, top = (float(v) for v in (box.left, box.bottom, box.right, box.top))
    return abs(right - left), abs(top - bottom)


def _positive(size: tuple[float, float]) -> bool:
    return size[0] > 0 and size[1] > 0 and size[0] < float("inf") and size[1] < float("inf")


def _rotation(page: PageObject) -> int | None:
    raw = page.get(PA.ROTATE, 0)
    if hasattr(raw, "get_object"):
        raw = raw.get_object()
    if isinstance(raw, bool) or not isinstance(raw, int | float) or raw != int(raw):
        return None
    degrees = int(raw)
    return degrees % 360 if degrees % 90 == 0 else None


def _entry(index: int, page: PageObject) -> dict[str, object]:
    try:
        crop = _size(page.cropbox)
        rotation = _rotation(page)
        if _positive(crop) and rotation is not None:
            return _page(index, crop, rotation, READY)
    except (PyPdfError, ValueError, TypeError, ArithmeticError):
        pass
    try:
        media = _size(page.mediabox)
    except (PyPdfError, ValueError, TypeError, ArithmeticError):
        media = (0.0, 0.0)
    return _page(index, media if _positive(media) else (1.0, 1.0), 0, FAILED)


def _page(index: int, size: tuple[float, float], rotation: int, state: str) -> dict[str, object]:
    return {
        "pageIndex": index,
        "width": size[0],
        "height": size[1],
        "rotation": rotation,
        "state": state,
    }


def _declared_count(reader: PdfReader) -> int:
    """``/Root`` -> ``/Pages`` -> ``/Count``, read before any page is visited."""
    root = cast(DictionaryObject, reader.trailer["/Root"].get_object())
    pages = cast(DictionaryObject, root["/Pages"].get_object())
    count = pages["/Count"].get_object()
    if isinstance(count, bool) or not isinstance(count, int) or count < 0:
        raise ValueError("bad page count")
    return int(count)


def parse_pdf(fileobj: BinaryIO, max_pages: int) -> PdfManifest | PdfFailure:
    try:
        reader = PdfReader(fileobj, strict=False)
        if reader.is_encrypted and not reader.decrypt(""):
            return PdfFailure(PDF_ENCRYPTED)
        count = _declared_count(reader)
        if count > max_pages:
            return PdfFailure(PDF_TOO_MANY_PAGES)
        pages = tuple(_entry(i + 1, reader.pages[i]) for i in range(min(count, max_pages)))
    except Exception:
        return PdfFailure(PDF_UNREADABLE)
    return PdfManifest(pages)


log = logging.getLogger(__name__)
CHILD_MODULE = "nanobim_backend.infra.pdf_child"
MAX_OUTPUT_BYTES = 64 * 1024 * 1024


class PypdfInspector:
    def __init__(self, timeout_s: float = 30.0) -> None:
        self._timeout_s = timeout_s

    def inspect(self, fileobj: BinaryIO, max_pages: int) -> PdfManifest | PdfFailure:
        with tempfile.NamedTemporaryFile(prefix="nanobim-pdf-") as tmp:
            fileobj.seek(0)
            shutil.copyfileobj(fileobj, tmp)
            tmp.flush()
            return self._run_child(tmp.name, max_pages)

    def _run_child(self, path: str, max_pages: int) -> PdfManifest | PdfFailure:
        try:
            done = subprocess.run(
                [sys.executable, "-I", "-m", CHILD_MODULE, path, str(max_pages)],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=self._timeout_s,
                check=False,
                env={},
            )
        except subprocess.TimeoutExpired:  # run() kills the child before re-raising
            return PdfFailure(PDF_PARSE_TIMEOUT)
        except OSError as exc:
            log.warning("pdf parser could not start: %s", type(exc).__name__)
            return PdfFailure(PDF_UNREADABLE)
        if done.returncode != 0 or len(done.stdout) > MAX_OUTPUT_BYTES:
            log.warning("pdf parser child failed: exit %s", done.returncode)
            return PdfFailure(PDF_UNREADABLE)
        try:
            out = json.loads(done.stdout)
            if "failure" in out:
                return PdfFailure(str(out["failure"]))
            return PdfManifest(tuple(dict(p) for p in out["pages"]))
        except (ValueError, KeyError, TypeError) as exc:
            log.warning("pdf parser output rejected: %s", type(exc).__name__)
            return PdfFailure(PDF_UNREADABLE)

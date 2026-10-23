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

from pypdf import PdfReader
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


def _resolve(value: object) -> object:
    return value.get_object() if hasattr(value, "get_object") else value


def _box(raw: object) -> RectangleObject | None:
    array = _resolve(raw)
    if not isinstance(array, list) or len(array) != 4:
        return None
    numbers = [_resolve(v) for v in array]
    if any(isinstance(v, bool) or not isinstance(v, int | float) for v in numbers):
        return None
    return RectangleObject(tuple(float(cast(float, v)) for v in numbers))


def _rotation(raw: object) -> int | None:
    raw = _resolve(raw)
    if isinstance(raw, bool) or not isinstance(raw, int | float) or raw != int(raw):
        return None
    degrees = int(raw)
    return degrees % 360 if degrees % 90 == 0 else None


def _entry(index: int, attrs: dict[str, object]) -> dict[str, object]:
    """``attrs`` holds the leaf's own and inherited ``/MediaBox``, ``/CropBox``, ``/Rotate``."""
    media = _box(attrs[PA.MEDIABOX]) if PA.MEDIABOX in attrs else None
    try:
        crop = _box(attrs[PA.CROPBOX]) if PA.CROPBOX in attrs else media
        rotation = _rotation(attrs.get(PA.ROTATE, 0))
        if crop is not None and rotation is not None:
            size = _size(crop)
            if _positive(size):
                return _page(index, size, rotation, READY)
    except (PyPdfError, ValueError, TypeError, ArithmeticError):
        pass
    try:
        fallback = _size(media) if media is not None else (0.0, 0.0)
    except (PyPdfError, ValueError, TypeError, ArithmeticError):
        fallback = (0.0, 0.0)
    return _page(index, fallback if _positive(fallback) else (1.0, 1.0), 0, FAILED)


def _page(index: int, size: tuple[float, float], rotation: int, state: str) -> dict[str, object]:
    return {
        "pageIndex": index,
        "width": size[0],
        "height": size[1],
        "rotation": rotation,
        "state": state,
    }


def _pages_root(reader: PdfReader) -> DictionaryObject:
    root = cast(DictionaryObject, reader.trailer["/Root"].get_object())
    pages = _resolve(root["/Pages"])
    if not isinstance(pages, DictionaryObject) or _resolve(pages.get("/Type")) != "/Pages":
        raise ValueError("bad page tree root")
    return pages


def _declared_count(pages: DictionaryObject) -> int:
    """``/Root`` -> ``/Pages`` -> ``/Count``, read before any page is visited."""
    count = _resolve(pages["/Count"])
    if isinstance(count, bool) or not isinstance(count, int) or count < 1:
        raise ValueError("bad page count")
    return count


def _walk(root: DictionaryObject, max_pages: int) -> list[dict[str, object]] | PdfFailure:
    """Iterative page-tree walk; stops the moment more than ``max_pages`` leaves are seen."""
    leaves: list[dict[str, object]] = []
    visited: set[int] = set()
    stack: list[tuple[object, dict[str, object]]] = [(root, {})]
    while stack:
        ref, inherited = stack.pop()
        ident = getattr(ref, "idnum", None)
        if ident is not None:
            if ident in visited:
                raise ValueError("page tree cycle")
            visited.add(ident)
        node = _resolve(ref)
        if not isinstance(node, DictionaryObject):
            raise ValueError("bad page tree node")
        node_type = _resolve(node.get("/Type"))
        attrs = dict(inherited)
        for key in (PA.MEDIABOX, PA.CROPBOX, PA.ROTATE):
            if key in node:
                attrs[key] = node[key]
        if node_type == "/Pages":
            kids = _resolve(node["/Kids"])
            if not isinstance(kids, list):
                raise ValueError("bad kids")
            stack.extend((kid, attrs) for kid in reversed(kids))
            continue
        if node_type != "/Page" or "/Kids" in node:
            raise ValueError("bad page leaf")
        leaves.append(attrs)
        if len(leaves) > max_pages:
            return PdfFailure(PDF_TOO_MANY_PAGES)
    return leaves


def parse_pdf(fileobj: BinaryIO, max_pages: int) -> PdfManifest | PdfFailure:
    try:
        reader = PdfReader(fileobj, strict=False)
        if reader.is_encrypted and not reader.decrypt(""):
            return PdfFailure(PDF_ENCRYPTED)
        root = _pages_root(reader)
        count = _declared_count(root)
        if count > max_pages:
            return PdfFailure(PDF_TOO_MANY_PAGES)
        leaves = _walk(root, max_pages)
        if isinstance(leaves, PdfFailure):
            return leaves
        if len(leaves) != count:
            return PdfFailure(PDF_UNREADABLE)
        pages = tuple(_entry(i + 1, attrs) for i, attrs in enumerate(leaves))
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

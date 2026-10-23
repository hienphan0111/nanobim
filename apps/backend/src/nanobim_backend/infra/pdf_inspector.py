"""PDF page manifest with pypdf: only page boxes and ``/Rotate`` are read.

Nothing is rendered or executed: no JavaScript, action or embedded file is touched.
"""

from __future__ import annotations

from typing import BinaryIO

from pypdf import PageObject, PdfReader
from pypdf.constants import PageAttributes as PA
from pypdf.errors import PyPdfError
from pypdf.generic import RectangleObject

from nanobim_backend.app.source_scan import (
    PDF_ENCRYPTED,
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


class PypdfInspector:
    def inspect(self, fileobj: BinaryIO, max_pages: int) -> PdfManifest | PdfFailure:
        try:
            reader = PdfReader(fileobj, strict=False)
            if reader.is_encrypted and not reader.decrypt(""):
                return PdfFailure(PDF_ENCRYPTED)
            count = len(reader.pages)
            if count > max_pages:
                return PdfFailure(PDF_TOO_MANY_PAGES)
            pages = tuple(_entry(i + 1, reader.pages[i]) for i in range(count))
        except Exception:
            return PdfFailure(PDF_UNREADABLE)
        return PdfManifest(pages)

"""PDFs generated with ``pypdf.PdfWriter``; no binary fixtures are committed."""

from __future__ import annotations

import io

from pypdf import PdfWriter
from pypdf.generic import NameObject, NumberObject, RectangleObject

A4 = (595, 842)
A3_LANDSCAPE = (1191, 842)


def three_pages() -> PdfWriter:
    """A4 portrait, A3 landscape, and A4 with ``/Rotate 90``."""
    writer = PdfWriter()
    writer.add_blank_page(*A4)
    writer.add_blank_page(*A3_LANDSCAPE)
    writer.add_blank_page(*A4).rotate(90)
    return writer


def pdf_bytes(writer: PdfWriter, password: str | None = None) -> bytes:
    if password is not None:
        writer.encrypt(user_password=password, owner_password="owner")
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def raw_rotate(writer: PdfWriter, index: int, value: int) -> None:
    """Set ``/Rotate`` without pypdf's multiple-of-90 check."""
    writer.pages[index][NameObject("/Rotate")] = NumberObject(value)


def set_crop(writer: PdfWriter, index: int, box: tuple[float, float, float, float]) -> None:
    writer.pages[index].cropbox = RectangleObject(box)

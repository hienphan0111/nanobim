"""PypdfInspector on PDFs generated in the test."""

from __future__ import annotations

import io

from pypdf import PdfWriter

from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.source_scan import PdfFailure, PdfManifest
from nanobim_backend.infra.pdf_inspector import PypdfInspector
from tests.pdf_fixtures import pdf_bytes, raw_rotate, set_crop, three_pages


def inspect(data: bytes, max_pages: int = 5000) -> PdfManifest | PdfFailure:
    return PypdfInspector().inspect(io.BytesIO(data), max_pages)


def pages(data: bytes) -> list[dict[str, object]]:
    result = inspect(data)
    assert isinstance(result, PdfManifest)
    return [dict(p) for p in result.pages]


def test_three_page_sizes_and_rotation() -> None:
    assert pages(pdf_bytes(three_pages())) == [
        {"pageIndex": 1, "width": 595.0, "height": 842.0, "rotation": 0, "state": "READY"},
        {"pageIndex": 2, "width": 1191.0, "height": 842.0, "rotation": 0, "state": "READY"},
        {"pageIndex": 3, "width": 595.0, "height": 842.0, "rotation": 90, "state": "READY"},
    ]


def test_negative_rotation_is_normalized() -> None:
    writer = PdfWriter()
    writer.add_blank_page(100, 200)
    raw_rotate(writer, 0, -90)
    [page] = pages(pdf_bytes(writer))
    assert (page["rotation"], page["state"]) == (270, "READY")


def test_crop_box_smaller_than_media_box_wins() -> None:
    writer = PdfWriter()
    writer.add_blank_page(600, 800)
    set_crop(writer, 0, (10, 20, 310, 420))
    [page] = pages(pdf_bytes(writer))
    assert (page["width"], page["height"]) == (300.0, 400.0)


def test_zero_area_crop_box_fails_the_page_with_media_size() -> None:
    writer = PdfWriter()
    writer.add_blank_page(600, 800)
    writer.add_blank_page(50, 50)
    set_crop(writer, 0, (10, 10, 10, 400))
    first, second = pages(pdf_bytes(writer))
    assert first == {
        "pageIndex": 1,
        "width": 600.0,
        "height": 800.0,
        "rotation": 0,
        "state": "FAILED",
    }
    assert second["state"] == "READY"


def test_rotate_not_multiple_of_90_fails_the_page() -> None:
    writer = PdfWriter()
    writer.add_blank_page(100, 200)
    raw_rotate(writer, 0, 45)
    [page] = pages(pdf_bytes(writer))
    assert (page["width"], page["height"], page["rotation"], page["state"]) == (
        100.0,
        200.0,
        0,
        "FAILED",
    )


def test_every_manifest_validates_against_the_contract() -> None:
    writer = three_pages()
    raw_rotate(writer, 0, 45)
    manifest = inspect(pdf_bytes(writer))
    assert isinstance(manifest, PdfManifest)
    wrapped = {"documentRevisionId": "0b0c1c0e-6a4a-4d0f-9d3a-1f0d6a0b9c11", **manifest.to_json()}
    assert get_registry().validate("page-manifest", wrapped) == []


def test_failures() -> None:
    assert inspect(b"%PDF-1.7\ngarbage") == PdfFailure("PDF_UNREADABLE")
    assert inspect(pdf_bytes(three_pages(), password="pw")) == PdfFailure("PDF_ENCRYPTED")
    assert inspect(pdf_bytes(three_pages()), max_pages=2) == PdfFailure("PDF_TOO_MANY_PAGES")
    assert isinstance(inspect(pdf_bytes(three_pages()), max_pages=3), PdfManifest)

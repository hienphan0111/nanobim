"""PypdfInspector on PDFs generated in the test."""

from __future__ import annotations

import io
import logging
import sys
from typing import cast

import pytest
from pypdf import PdfWriter
from pypdf.generic import ArrayObject, DictionaryObject, NameObject, NumberObject

from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.source_scan import PdfFailure, PdfManifest
from nanobim_backend.infra.pdf_inspector import PypdfInspector, parse_pdf
from tests.pdf_fixtures import pdf_bytes, raw_rotate, set_crop, three_pages


def inspect(data: bytes, max_pages: int = 5000) -> PdfManifest | PdfFailure:
    if sys.platform == "win32":
        pytest.skip("the PDF child process sets POSIX resource limits; the backend runs on Linux")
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


def test_indirect_rotate_is_resolved() -> None:
    writer = PdfWriter()
    writer.add_blank_page(100, 200)
    set_crop(writer, 0, (0, 0, 50, 60))
    writer.pages[0][NameObject("/Rotate")] = writer._add_object(NumberObject(90))
    [page] = pages(pdf_bytes(writer))
    assert (page["width"], page["height"], page["rotation"], page["state"]) == (
        50.0,
        60.0,
        90,
        "READY",
    )


def test_page_limit_is_checked_from_declared_count_before_pages(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def boom(*_: object) -> None:
        raise AssertionError("page visited")

    monkeypatch.setattr("nanobim_backend.infra.pdf_inspector._entry", boom)
    assert parse_pdf(io.BytesIO(pdf_bytes(three_pages())), 2) == PdfFailure("PDF_TOO_MANY_PAGES")


def test_timeout_kills_the_child() -> None:
    result = PypdfInspector(timeout_s=0.001).inspect(io.BytesIO(pdf_bytes(three_pages())), 10)
    assert result == PdfFailure("PDF_PARSE_TIMEOUT")


def test_document_content_never_reaches_logs(caplog: pytest.LogCaptureFixture) -> None:
    marker = b"PRIVATE_DOCUMENT_DATA_"
    data = pdf_bytes(three_pages()).replace(
        b"/Type /Page\n", b"/Type /Page\n/" + marker + b" <<\n", 1
    )
    data += b"\ntrailer << /" + marker + b" (x) /Root 99 0 R >>\n%%EOF"
    with caplog.at_level(logging.DEBUG):
        PypdfInspector().inspect(io.BytesIO(data), 10)
        PypdfInspector().inspect(io.BytesIO(b"%PDF-1.7\n/" + marker + b" <<<<"), 10)
    assert marker.decode() not in caplog.text
    assert all(marker.decode() not in str(r.args) for r in caplog.records)


def _pages_dict(writer: PdfWriter) -> DictionaryObject:
    return cast(DictionaryObject, writer._pages.get_object())


def _tree_pdf(mutate: object) -> bytes:
    writer = three_pages()
    mutate(writer)  # type: ignore[operator]
    return pdf_bytes(writer)


def _set_count(value: int) -> object:
    def mutate(writer: PdfWriter) -> None:
        _pages_dict(writer)[NameObject("/Count")] = NumberObject(value)

    return mutate


def test_understated_count_is_too_many_or_mismatch() -> None:
    data = _tree_pdf(_set_count(1))
    assert inspect(data, max_pages=2) == PdfFailure("PDF_TOO_MANY_PAGES")
    assert inspect(data, max_pages=5) == PdfFailure("PDF_UNREADABLE")


def test_bad_counts_are_unreadable() -> None:
    assert inspect(_tree_pdf(_set_count(0))) == PdfFailure("PDF_UNREADABLE")
    assert inspect(_tree_pdf(_set_count(7))) == PdfFailure("PDF_UNREADABLE")


def test_kids_cycle_is_unreadable() -> None:
    def mutate(writer: PdfWriter) -> None:
        root = _pages_dict(writer)
        cast(ArrayObject, root["/Kids"]).append(writer._pages)

    assert inspect(_tree_pdf(mutate)) == PdfFailure("PDF_UNREADABLE")


@pytest.mark.parametrize("node_type", [None, "/Catalog", "/Pages"])
def test_non_page_leaf_is_unreadable(node_type: str | None) -> None:
    writer = PdfWriter()
    page = writer.add_blank_page(100, 200)
    if node_type is None:
        del page["/Type"]
    else:
        page[NameObject("/Type")] = NameObject(node_type)
    assert inspect(pdf_bytes(writer)) == PdfFailure("PDF_UNREADABLE")


def test_page_with_kids_is_unreadable() -> None:
    writer = PdfWriter()
    page = writer.add_blank_page(100, 200)
    child = DictionaryObject(
        {NameObject("/Type"): NameObject("/Page"), NameObject("/MediaBox"): page.mediabox}
    )
    page[NameObject("/Kids")] = ArrayObject([writer._add_object(child)])
    assert inspect(pdf_bytes(writer)) == PdfFailure("PDF_UNREADABLE")


def test_page_tree_root_must_be_a_pages_node() -> None:
    writer = three_pages()
    _pages_dict(writer)[NameObject("/Type")] = NameObject("/Catalog")
    assert inspect(pdf_bytes(writer)) == PdfFailure("PDF_UNREADABLE")


def test_rotate_is_inherited_from_pages_node() -> None:
    writer = PdfWriter()
    writer.add_blank_page(100, 200)
    _pages_dict(writer)[NameObject("/Rotate")] = NumberObject(90)
    [entry] = pages(pdf_bytes(writer))
    assert (entry["rotation"], entry["state"]) == (90, "READY")

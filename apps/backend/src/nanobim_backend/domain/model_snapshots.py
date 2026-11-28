"""Server-side hashes of model snapshots (pure, no I/O).

``compute_scope_hash`` ports the scope-hash algorithm of ``snapshot-request.json``;
``ContentHasher`` implements the ``contentSha256`` canonical form of ``model-snapshot.json``.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable, Mapping, Sequence
from typing import Any


def _dedupe_sort(values: Iterable[str]) -> list[str]:
    """Dedupe, then sort ordinally by unsigned UTF-16 code units (not code points)."""
    return sorted(set(values), key=lambda s: s.encode("utf-16-be", "surrogatepass"))


def _compact(value: object) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def compute_scope_hash(
    kind: str,
    element_refs: Sequence[str],
    view_unique_id: str | None,
    include_links: bool,
    fields: Sequence[str],
) -> str:
    payload = {
        "kind": kind,
        "elementRefs": _dedupe_sort(element_refs),
        "viewUniqueId": view_unique_id,
        "includeLinks": include_links,
        "fields": _dedupe_sort(fields),
    }
    return hashlib.sha256(_compact(payload).encode("utf-8")).hexdigest()


def _element_line(element: Mapping[str, Any]) -> str:
    parameters: list[dict[str, Any]] = []
    for p in element["parameters"]:
        item: dict[str, Any] = {"parameterIdentity": p["parameterIdentity"], "value": p["value"]}
        if p.get("unit") is not None:
            item["unit"] = p["unit"]
        parameters.append(item)
    return _compact(
        {
            "uniqueId": element["uniqueId"],
            "documentKey": element["documentKey"],
            "linkInstancePath": element["linkInstancePath"],
            "parameters": parameters,
        }
    )


def complete_declaration_errors(
    declared_state: str,
    epoch_start: int,
    epoch_end: int,
    coverage: Mapping[str, Any],
    element_count: int,
) -> list[str]:
    """Reasons a declared ``COMPLETE`` is inconsistent (DATA-6); empty for ``PARTIAL``/valid.

    Mirrors ``SnapshotStore.cs``: unchanged epoch, everything expected was read, nothing
    unsupported or failed, and ``read`` equals the element count.
    """
    if declared_state != "COMPLETE":
        return []
    errors: list[str] = []
    if epoch_end != epoch_start:
        errors.append("epochEnd must equal epochStart")
    read = coverage.get("read")
    if read != coverage.get("expected"):
        errors.append("coverage.read must equal coverage.expected")
    if coverage.get("unsupported") != 0:
        errors.append("coverage.unsupported must be 0")
    if coverage.get("failed") != 0:
        errors.append("coverage.failed must be 0")
    if read != element_count:
        errors.append("coverage.read must equal elementCount")
    return errors


class ContentHasher:
    """Incremental ``contentSha256``: feed pages in order, then read ``hexdigest``."""

    def __init__(self) -> None:
        self._sha = hashlib.sha256()
        self._first = True

    def add_page(self, elements: Sequence[Mapping[str, Any]]) -> None:
        for element in elements:
            line = _element_line(element)
            self._sha.update((line if self._first else "\n" + line).encode("utf-8"))
            self._first = False

    def hexdigest(self) -> str:
        return self._sha.hexdigest()


def compute_content_sha256(pages: Iterable[Sequence[Mapping[str, Any]]]) -> str:
    hasher = ContentHasher()
    for page in pages:
        hasher.add_page(page)
    return hasher.hexdigest()

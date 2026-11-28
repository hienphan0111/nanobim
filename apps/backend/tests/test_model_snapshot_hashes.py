import hashlib
import json
from pathlib import Path
from typing import Any

from nanobim_backend.domain.model_snapshots import (
    ContentHasher,
    compute_content_sha256,
    compute_scope_hash,
)

EXAMPLE = Path(__file__).resolve().parents[3] / "docs/prd/contracts/examples/snapshot-request.json"


def test_contract_example_vector() -> None:
    ex = json.loads(EXAMPLE.read_text(encoding="utf-8"))
    scope = ex["scope"]
    got = compute_scope_hash(
        scope["kind"], scope["elementRefs"], None, scope["includeLinks"], ex["fields"]
    )
    assert got == scope["scopeHash"]
    assert got == "01923755b2b9c1a5588015ce8c04bef4101b7bc0b9fed885e37ebf57e938a468"


def test_dedupes_and_sorts_refs_and_fields() -> None:
    assert compute_scope_hash(
        "EXPLICIT_IDS", ["a", "b"], None, False, ["x", "y"]
    ) == compute_scope_hash("EXPLICIT_IDS", ["b", "a", "b"], None, False, ["y", "x", "y"])


def test_view_unique_id_changes_hash() -> None:
    assert compute_scope_hash("EXPLICIT_IDS", ["a"], None, False, ["x"]) != compute_scope_hash(
        "EXPLICIT_IDS", ["a"], "v", False, ["x"]
    )


def test_utf16_ordinal_sort() -> None:
    # U+FF61 < U+1F600 by code point, but the surrogate 0xD83D < 0xFF61 in UTF-16.
    a, b = "｡", "\U0001f600"
    expected = (
        '{"kind":"K","elementRefs":["'
        + b
        + '","'
        + a
        + '"],"viewUniqueId":null,"includeLinks":true,"fields":[]}'
    )
    assert (
        compute_scope_hash("K", [a, b], None, True, [])
        == hashlib.sha256(expected.encode()).hexdigest()
    )
    assert compute_scope_hash("K", [b, a, a], None, True, []) == compute_scope_hash(
        "K", [a, b], None, True, []
    )


def test_ordinal_sort_and_utf8_vectors_shared_with_desktop() -> None:
    # Same canonical strings as apps/desktop/src/renderer/pages/snapshot-scope-hash.test.ts.
    ordinal = (
        '{"kind":"K","elementRefs":["B","_","a"],'
        '"viewUniqueId":null,"includeLinks":true,"fields":[]}'
    )
    assert (
        compute_scope_hash("K", ["a", "B", "_"], None, True, [])
        == hashlib.sha256(ordinal.encode()).hexdigest()
    )
    non_ascii = (
        '{"kind":"K","elementRefs":["é"],"viewUniqueId":null,"includeLinks":false,"fields":[]}'
    )
    assert (
        compute_scope_hash("K", ["é"], None, False, [])
        == hashlib.sha256(non_ascii.encode("utf-8")).hexdigest()
    )


def test_content_hash_keeps_link_instance_path_order() -> None:
    a = {**_el("u1", "a"), "linkInstancePath": ["l1", "l2"]}
    b = {**_el("u1", "a"), "linkInstancePath": ["l2", "l1"]}
    assert compute_content_sha256([[a]]) != compute_content_sha256([[b]])


def _el(uid: str, value: Any, unit: str | None = "mm") -> dict[str, Any]:
    p: dict[str, Any] = {"parameterIdentity": "builtin:X", "value": value}
    if unit is not None:
        p["unit"] = unit
    return {"uniqueId": uid, "documentKey": "d", "linkInstancePath": [], "parameters": [p]}


def test_content_hash_empty() -> None:
    assert compute_content_sha256([]) == hashlib.sha256(b"").hexdigest()


def test_content_hash_canonical_form() -> None:
    els = [_el("u1", "Tường é", None), _el("u2", 1.5)]
    expected = (
        '{"uniqueId":"u1","documentKey":"d","linkInstancePath":[],'
        '"parameters":[{"parameterIdentity":"builtin:X","value":"Tường é"}]}\n'
        '{"uniqueId":"u2","documentKey":"d","linkInstancePath":[],'
        '"parameters":[{"parameterIdentity":"builtin:X","value":1.5,"unit":"mm"}]}'
    )
    assert compute_content_sha256([els]) == hashlib.sha256(expected.encode()).hexdigest()


def test_content_hash_ignores_dict_key_order() -> None:
    e = _el("u1", True)
    shuffled = {
        "parameters": [{"unit": "mm", "value": True, "parameterIdentity": "builtin:X"}],
        "linkInstancePath": [],
        "documentKey": "d",
        "uniqueId": "u1",
    }
    assert compute_content_sha256([[e]]) == compute_content_sha256([[shuffled]])


def test_content_hash_independent_of_page_split_and_sensitive_to_change() -> None:
    els = [_el("u1", "a"), _el("u2", 2), _el("u3", None)]
    one = compute_content_sha256([els])
    assert compute_content_sha256([els[:1], els[1:2], els[2:]]) == one
    assert compute_content_sha256([els[:1], [], els[1:]]) == one
    h = ContentHasher()
    for page in (els[:2], els[2:]):
        h.add_page(page)
    assert h.hexdigest() == one
    assert compute_content_sha256([[els[1], els[0], els[2]]]) != one
    assert compute_content_sha256([[_el("u1", "b"), els[1], els[2]]]) != one

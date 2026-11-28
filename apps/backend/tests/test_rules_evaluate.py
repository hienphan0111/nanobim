"""evaluate_ruleset parity with the shared F-RVT-RULES oracle plus engine behaviours."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from nanobim_backend.domain.rules.evaluate import ABSENT, evaluate_ruleset

REPO = Path(__file__).resolve().parents[3]
FIXTURE = json.loads(
    (REPO / "packages/check-core/src/rules/fixtures/F-RVT-RULES.json").read_text("utf-8")
)
BASELINE = json.loads(
    (REPO / "docs/prd/contracts/examples/ruleset-version.baseline.json").read_text("utf-8")
)

# Cases are discovered from the fixture: the top-level ruleset/input/expected/run is "main" and
# every other object carrying ``expected`` is a case. Timeout cases depend on the TS wall-clock
# budget, which the Python engine intentionally lacks (checkpoint abort instead): skipped by name.
CASES: dict[str, dict[str, Any]] = {
    "main": {
        "ruleset": FIXTURE["ruleset"],
        "input": FIXTURE["input"],
        "expected": FIXTURE["expected"],
        "run": FIXTURE["run"],
    }
}
for _name, _v in FIXTURE.items():
    if isinstance(_v, dict) and "expected" in _v:
        CASES[_name] = _v

RULE = {"version": 1, "title": "t", "message": "m", "severity": "LOW"}


def _run(case: dict[str, Any]) -> Any:
    inp = case["input"]
    return evaluate_ruleset(
        case["ruleset"],
        inp["snapshotState"],
        inp["fields"],
        inp.get("coverage"),
        iter(inp["elements"]),
    )


@pytest.mark.parametrize("name", sorted(CASES))
def test_parity(name: str) -> None:
    if name == "timeout":
        pytest.skip("timeout case: TS wall-clock budget is not ported (checkpoint abort instead)")
    case = CASES[name]
    res = _run(case)
    assert len(res.rows) == len(case["expected"])
    # The fixture lists ruleId/uniqueId/status/reason, plus relatedUniqueIds where it asserts them.
    got = [
        {
            "ruleId": r["rule_id"],
            "uniqueId": r["unique_id"],
            "status": r["status"],
            **({"reason": r["reason"]} if "reason" in r else {}),
            **({"relatedUniqueIds": r["related_unique_ids"]} if "relatedUniqueIds" in e else {}),
        }
        for r, e in zip(res.rows, case["expected"], strict=True)
    ]
    assert got == case["expected"]
    assert res.run == case["run"]


def test_partial_only_duplicates_fail() -> None:
    res = _run(CASES["partial"])
    assert [(r["status"], r.get("reason")) for r in res.rows] == [
        ("NOT_EVALUATED", "PARTIAL_SCOPE"),
        ("FAIL", None),
        ("FAIL", None),
    ]
    assert res.run["reasons"] == ["SNAPSHOT_PARTIAL"]


def _el(uid: str, mark: object, field: str = "builtin:A", doc: str = "d") -> dict[str, Any]:
    return {
        "uniqueId": uid,
        "documentKey": doc,
        "linkInstancePath": [],
        "parameters": [{"parameterIdentity": field, "value": mark}],
    }


def _rs(kind: str) -> dict[str, Any]:
    return {"rules": [{**RULE, "ruleId": "r", "check": {"kind": kind, "field": "builtin:A"}}]}


def test_baseline_ruleset_small_fixture() -> None:
    f = "builtin:ALL_MODEL_MARK"
    els = [
        _el("a", "ABC-1", f),
        _el("b", "ABC-1", f),
        _el("c", "bad", f),
        _el("d", None, f),
        {"uniqueId": "e", "documentKey": "d", "parameters": []},
    ]
    res = evaluate_ruleset(BASELINE, "COMPLETE", [f], None, els)
    by = {(r["rule_id"], r["unique_id"]): r for r in res.rows}
    assert len(res.rows) == 15
    assert [r["rule_id"] for r in res.rows[::5]] == [
        "mark-bat-buoc",
        "mark-khong-trung",
        "mark-dinh-dang",
    ]
    assert by["mark-bat-buoc", "d"]["status"] == "FAIL"
    assert by["mark-bat-buoc", "e"]["reason"] == "PARAMETER_ABSENT"
    assert by["mark-bat-buoc", "e"]["actual"] is ABSENT
    assert by["mark-khong-trung", "a"]["related_unique_ids"] == ["b"]
    assert by["mark-dinh-dang", "c"]["status"] == "FAIL"
    assert by["mark-dinh-dang", "a"]["status"] == "PASS"
    assert res.summary[0]["counts"]["FAIL"] == 1


def test_unique_key_includes_document_and_trims() -> None:
    els = [_el("a", "x"), _el("b", " x "), _el("c", "x", doc="other")]
    res = evaluate_ruleset(_rs("UNIQUE"), "COMPLETE", ["builtin:A"], None, els)
    assert [r["status"] for r in res.rows] == ["FAIL", "FAIL", "PASS"]


def test_related_capped_at_20() -> None:
    els = [_el(f"e{i}", "x") for i in range(30)]
    res = evaluate_ruleset(_rs("UNIQUE"), "COMPLETE", ["builtin:A"], None, els)
    assert all(len(r["related_unique_ids"]) == 20 for r in res.rows)


def _rs_n(kind: str, n: int) -> dict[str, Any]:
    rule = {**RULE, "check": {"kind": kind, "field": "builtin:A"}}
    return {"rules": [{**rule, "ruleId": f"r{i}"} for i in range(n)]}


def test_checkpoint_called_every_500_rows() -> None:
    calls = 0

    def cp() -> None:
        nonlocal calls
        calls += 1

    # 499 elements never trigger the per-element checkpoint, so every call comes from rows.
    els = [_el(f"e{i}", "x") for i in range(499)]
    res = evaluate_ruleset(_rs_n("REQUIRED", 4), "COMPLETE", ["builtin:A"], None, els, cp)
    assert len(res.rows) == 1996
    assert calls == 3


def test_checkpoint_exception_while_emitting_rows_propagates() -> None:
    class Abort(Exception):
        pass

    rows_seen: list[int] = []

    def cp() -> None:
        rows_seen.append(1)
        raise Abort

    els = [_el(f"e{i}", "x") for i in range(300)]
    with pytest.raises(Abort):
        evaluate_ruleset(_rs_n("REQUIRED", 2), "COMPLETE", ["builtin:A"], None, els, cp)
    assert rows_seen == [1]


def test_checkpoint_exception_while_consuming_elements_propagates() -> None:
    class Abort(Exception):
        pass

    def cp() -> None:
        raise Abort

    els = [_el(f"e{i}", "x") for i in range(600)]
    with pytest.raises(Abort):
        evaluate_ruleset(_rs("REQUIRED"), "COMPLETE", ["builtin:A"], None, els, cp)


class _Sentinel:
    """Unused parameter payload; a weakref reveals whether the evaluator retained it."""


def test_projection_keeps_only_referenced_fields_and_checkpoints_while_consuming() -> None:
    import gc
    import weakref

    refs: list[weakref.ref[_Sentinel]] = []
    consumed = 0
    first_checkpoint_at: list[int] = []

    def gen() -> Any:
        nonlocal consumed
        for i in range(10_000):
            junk = _Sentinel()
            refs.append(weakref.ref(junk))
            consumed += 1
            yield {
                "uniqueId": f"e{i}",
                "documentKey": "d",
                "parameters": [
                    {"parameterIdentity": "builtin:A", "value": "x"},
                    *({"parameterIdentity": f"builtin:U{k}", "value": junk} for k in range(5)),
                ],
            }

    def cp() -> None:
        if not first_checkpoint_at:
            first_checkpoint_at.append(consumed)

    res = evaluate_ruleset(_rs("REQUIRED"), "COMPLETE", ["builtin:A"], None, gen(), cp)
    assert len(res.rows) == 10_000
    assert first_checkpoint_at == [500]
    gc.collect()
    assert all(r() is None for r in refs)


def test_unique_group_of_10000_is_bounded() -> None:
    import time

    els = [_el(f"e{i}", "x") for i in range(10_000)]
    t = time.perf_counter()
    res = evaluate_ruleset(_rs("UNIQUE"), "COMPLETE", ["builtin:A"], None, els)
    assert time.perf_counter() - t < 1.0
    assert all(len(r["related_unique_ids"]) == 20 for r in res.rows)
    assert res.rows[0]["related_unique_ids"] == [f"e{i}" for i in range(1, 21)]
    assert res.rows[100]["related_unique_ids"] == [f"e{i}" for i in range(20)]

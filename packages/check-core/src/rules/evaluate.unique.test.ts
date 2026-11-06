import { describe, expect, it } from "vitest";
import { evaluateRuleset, type EvalElement, type RuleVersion } from "../index.js";

const F = "builtin:A";
const uniq = { ruleId: "u", version: 1, title: "U", message: "M", severity: "HIGH", check: { kind: "UNIQUE", field: F } } as RuleVersion;
const el = (id: string, value: unknown, doc = "d", path: unknown = null): EvalElement => ({
  uniqueId: id,
  documentKey: doc,
  linkInstancePath: path,
  parameters: [{ parameterIdentity: F, value }],
});
const run = (elements: EvalElement[], state: "COMPLETE" | "PARTIAL" = "COMPLETE", opts = {}, fields = [F], rules = [uniq]) =>
  evaluateRuleset({ rulesetId: "s", version: 1, title: "S", rules }, { snapshotState: state, fields, coverage: { n: 1 }, elements }, { now: () => 0, ...opts });

describe("UNIQUE", () => {
  it("pair fails with related ids", () => {
    const { rows } = run([el("a", "A-1"), el("b", "A-1")]);
    expect(rows.map((r) => [r.status, r.relatedUniqueIds])).toEqual([["FAIL", ["b"]], ["FAIL", ["a"]]]);
  });
  it("caps related at 20", () => {
    const { rows } = run(Array.from({ length: 25 }, (_, i) => el(`e${i}`, "x")));
    expect(rows.every((r) => r.status === "FAIL" && r.relatedUniqueIds?.length === 20)).toBe(true);
    expect(rows[0]?.relatedUniqueIds?.[0]).toBe("e1");
  });
  it("trims for grouping, keeps raw actual", () => {
    const { rows } = run([el("a", "A-1"), el("b", " A-1 ")]);
    expect(rows.map((r) => r.status)).toEqual(["FAIL", "FAIL"]);
    expect(rows[1]?.actual).toBe(" A-1 ");
  });
  it("scopes by document and link path, unambiguous key", () => {
    expect(run([el("a", "x", "d1"), el("b", "x", "d2")]).rows.map((r) => r.status)).toEqual(["PASS", "PASS"]);
    expect(run([el("a", "x", "d", ["a/b", "c"]), el("b", "x", "d", ["a", "b/c"])]).rows.map((r) => r.status)).toEqual(["PASS", "PASS"]);
    expect(run([el("a", "x", "d", ["a"]), el("b", "x", "d", ["a"])]).rows.map((r) => r.status)).toEqual(["FAIL", "FAIL"]);
  });
  it("skips empty, non-string and long values", () => {
    const { rows } = run([el("a", ""), el("b", 5), el("c", "x".repeat(257))]);
    expect(rows.map((r) => [r.status, r.reason])).toEqual([
      ["NOT_APPLICABLE", "EMPTY_VALUE"],
      ["NOT_EVALUATED", "UNSUPPORTED_VALUE_TYPE"],
      ["NOT_EVALUATED", "VALUE_TOO_LONG"],
    ]);
  });
  it("partial snapshot: singleton not evaluated, pair still fails", () => {
    const { rows, run: r } = run([el("a", "x"), el("b", "y"), el("c", "z"), el("d", "z")], "PARTIAL");
    expect(rows.map((x) => [x.status, x.reason])).toEqual([
      ["NOT_EVALUATED", "PARTIAL_SCOPE"],
      ["NOT_EVALUATED", "PARTIAL_SCOPE"],
      ["FAIL", undefined],
      ["FAIL", undefined],
    ]);
    expect(r).toEqual({ status: "PARTIAL", reasons: ["SNAPSHOT_PARTIAL"] });
  });
  it.each(["COMPLETE", "PARTIAL"] as const)("timeout in a %s snapshot excludes unvisited duplicates and leaves singletons unevaluated", (state) => {
    let t = 0;
    const now = () => (t += 1);
    const res = run([el("a", "x"), el("b", "x"), el("c", "y"), el("d", "y"), el("e", "x")], state, { now, budgetMs: 3 });
    expect(res.timedOut).toBe(true);
    expect(res.rows.map((r) => [r.status, r.reason, r.relatedUniqueIds])).toEqual([
      ["FAIL", undefined, ["b"]],
      ["FAIL", undefined, ["a"]],
      ["NOT_EVALUATED", "TIMEOUT", undefined],
      ["NOT_EVALUATED", "TIMEOUT", undefined],
      ["NOT_EVALUATED", "TIMEOUT", undefined],
    ]);
    expect(res.run).toEqual({ status: "PARTIAL", reasons: state === "PARTIAL" ? ["SNAPSHOT_PARTIAL", "TIMEOUT"] : ["TIMEOUT"] });
  });
});

describe("run, summary, coverage", () => {
  it("clean complete run", () => {
    const res = run([el("a", "x"), el("b", "y")]);
    expect(res.run).toEqual({ status: "COMPLETE", reasons: [] });
    expect(res.coverage).toEqual({ elements: { n: 1 }, rules: { rules: 1, evaluatedRows: 2, notEvaluatedRows: 0 } });
    expect(res.summary).toEqual([{ ruleId: "u", ruleVersion: 1, title: "U", severity: "HIGH", counts: { PASS: 2, FAIL: 0, NOT_APPLICABLE: 0, NOT_EVALUATED: 0 } }]);
  });
  it("missing fields give no evaluated rows and no PASS", () => {
    const req = { ...uniq, ruleId: "r", check: { kind: "REQUIRED", field: F } } as RuleVersion;
    const res = run([el("a", "x"), el("b", "x")], "COMPLETE", {}, [], [uniq, req]);
    expect(res.coverage.rules).toEqual({ rules: 2, evaluatedRows: 0, notEvaluatedRows: 4 });
    expect(res.rows.some((r) => r.status === "PASS")).toBe(false);
  });
  it("counts sum to elements per rule", () => {
    const res = run([el("a", "x"), el("b", "x"), el("c", ""), el("d", 3)]);
    for (const s of res.summary) expect(Object.values(s.counts).reduce((a, b) => a + b, 0)).toBe(4);
  });
});

import { describe, expect, it, vi } from "vitest";
import { evaluateRuleset, REASON_CODES, type EvalElement, type RuleVersion } from "../index.js";
import * as pattern from "./pattern.js";

const F = "builtin:A";
const G = "builtin:B";
const rule = (over: Record<string, unknown> = {}): RuleVersion =>
  ({
    ruleId: "r1",
    version: 1,
    title: "T",
    message: "M",
    severity: "HIGH",
    check: { kind: "REQUIRED", field: F },
    ...over,
  }) as RuleVersion;
const el = (params: Record<string, unknown>, id = "e1"): EvalElement => ({
  uniqueId: id,
  documentKey: "d",
  linkInstancePath: null,
  parameters: Object.entries(params).map(([parameterIdentity, value]) => ({ parameterIdentity, value })),
});
const run = (rules: RuleVersion[], elements: EvalElement[], fields = [F, G], opts = {}) =>
  evaluateRuleset(
    { rulesetId: "s", version: 1, title: "S", rules },
    { snapshotState: "COMPLETE", fields, coverage: {}, elements },
    { now: () => 0, ...opts },
  );
const one = (r: RuleVersion, params: Record<string, unknown>, fields = [F, G]) =>
  run([r], [el(params)], fields).rows[0];

describe("precedence", () => {
  it("invalid rule beats missing field", () => {
    const r = rule({ title: "", check: { kind: "REQUIRED", field: "builtin:Z" } });
    expect(one(r, {})?.reason).toBe("RULE_INVALID");
  });
  it("missing field beats false when", () => {
    const r = rule({ when: [{ field: G, op: "EQUALS", value: "x" }] });
    expect(one(r, { [G]: "y" }, [G])?.reason).toBe("FIELD_NOT_IN_SNAPSHOT");
  });
  it("false when beats absent check field", () => {
    const r = rule({ when: [{ field: G, op: "EQUALS", value: "x" }] });
    expect(one(r, { [G]: "y" })?.reason).toBe("CONDITION_FALSE");
  });
  it("invalid rule between valid ones does not stop them", () => {
    const rows = run([rule({ ruleId: "a" }), rule({ ruleId: "b", severity: "x" }), rule({ ruleId: "c" })], [el({ [F]: "v" })]).rows;
    expect(rows.map((r) => r.status)).toEqual(["PASS", "NOT_EVALUATED", "PASS"]);
  });
  it("preserves actual values for invalid rules", () => {
    const invalid = rule({ title: "" });
    for (const value of ["raw", null, 0, false]) {
      expect(one(invalid, { [F]: value })).toMatchObject({
        status: "NOT_EVALUATED", reason: "RULE_INVALID", actual: value,
      });
    }
  });
  it("a null rule does not prevent later valid rules from running", () => {
    // Deliberately malformed input must be rejected by the per-rule validator.
    const invalid = null as unknown as RuleVersion;
    const rows = run([rule({ ruleId: "a" }), invalid, rule({ ruleId: "c" })], [el({ [F]: "v" })]).rows;
    expect(rows.map((r) => r.reason ?? r.status)).toEqual(["PASS", "RULE_INVALID", "PASS"]);
  });
  it("a missing when field prevents evaluation", () => {
    const r = rule({ when: [{ field: G, op: "EMPTY" }] });
    expect(one(r, { [F]: "x", [G]: null }, [F])?.reason).toBe("FIELD_NOT_IN_SNAPSHOT");
  });
  it("timeout beats a false when and an absent check parameter", () => {
    let t = 0;
    const r = rule({ when: [{ field: G, op: "EQUALS", value: "x" }] });
    expect(run([r], [el({ [G]: "y" })], [F, G], { now: () => t++, budgetMs: 0 }).rows[0])
      .toMatchObject({ status: "NOT_EVALUATED", reason: "TIMEOUT" });
  });
});

describe("REQUIRED", () => {
  it.each([[null], [""], ["  "]])("%j fails", (v) => expect(one(rule(), { [F]: v })?.status).toBe("FAIL"));
  it.each([[0], [false], ["x"]])("%j passes", (v) => expect(one(rule(), { [F]: v })?.status).toBe("PASS"));
  it("absent is not applicable", () => {
    const r = one(rule(), {});
    expect([r?.status, r?.reason, r?.actual]).toEqual(["NOT_APPLICABLE", "PARAMETER_ABSENT", { absent: true }]);
  });
});

describe("ENUM and PATTERN", () => {
  const e = rule({ check: { kind: "ENUM", field: F, allowed: ["a", "B"] } });
  const p = rule({ check: { kind: "PATTERN", field: F, pattern: "a+" } });
  it("compiles each pattern once and reuses it for every element", () => {
    const compile = vi.spyOn(pattern, "compilePattern");
    // isSafePattern also compiles, so validation must not call it separately.
    const validatePattern = vi.spyOn(pattern, "isSafePattern");
    try {
      const rows = run([p], [el({ [F]: "aa" }), el({ [F]: "b" })]).rows;
      expect(rows.map((r) => r.status)).toEqual(["PASS", "FAIL"]);
      expect(compile).toHaveBeenCalledExactlyOnceWith("a+");
      expect(validatePattern).not.toHaveBeenCalled();
    } finally {
      compile.mockRestore();
      validatePattern.mockRestore();
    }
  });
  for (const r of [e, p]) {
    const k = r.check.kind;
    it(`${k} empty`, () => {
      expect(one(r, { [F]: null })?.reason).toBe("EMPTY_VALUE");
      expect(one(r, { [F]: "" })?.status).toBe("NOT_APPLICABLE");
    });
    it(`${k} unsupported type`, () => {
      expect(one(r, { [F]: 5 })?.reason).toBe("UNSUPPORTED_VALUE_TYPE");
      expect(one(r, { [F]: true })?.status).toBe("NOT_EVALUATED");
    });
    it(`${k} evaluates 256 characters and rejects 257`, () => {
      expect(one(r, { [F]: "a".repeat(257) })?.reason).toBe("VALUE_TOO_LONG");
      expect(one(r, { [F]: "a".repeat(256) })?.status).toBe(k === "ENUM" ? "FAIL" : "PASS");
    });
  }
  it("matching", () => {
    expect(one(e, { [F]: "a" })?.status).toBe("PASS");
    expect(one(e, { [F]: "b" })?.status).toBe("FAIL");
    expect(one(e, { [F]: " a" })?.status).toBe("FAIL");
    expect(one(p, { [F]: "aab" })?.status).toBe("FAIL");
    expect(one(p, { [F]: "aa" })?.expected).toEqual({ kind: "PATTERN", pattern: "a+" });
  });
});

describe("when", () => {
  it("EQUALS on a number is false; absent is false", () => {
    const r = rule({ when: [{ field: G, op: "EQUALS", value: "1" }] });
    expect(one(r, { [F]: "x", [G]: 1 })?.reason).toBe("CONDITION_FALSE");
    expect(one(r, { [F]: "x" })?.reason).toBe("CONDITION_FALSE");
  });
  it("IN, NOT_EMPTY, EMPTY", () => {
    const w = (op: object) => one(rule({ when: [{ field: G, ...op }] }), { [F]: "x", [G]: "q" })?.status;
    expect(w({ op: "IN", values: ["q"] })).toBe("PASS");
    expect(w({ op: "NOT_EMPTY" })).toBe("PASS");
    expect(w({ op: "EMPTY" })).toBe("NOT_APPLICABLE");
  });
});

describe("misc", () => {
  it("timeout with 1ms clock", () => {
    let t = 0;
    const els = [1, 2, 3, 4].map((i) => el({ [F]: "v" }, `e${i}`));
    const res = run([rule({ ruleId: "a" }), rule({ ruleId: "b" })], els, [F], { now: () => t++, budgetMs: 5 });
    const st = res.rows.map((r) => r.reason ?? r.status);
    expect(st).toEqual(["PASS", "PASS", "PASS", "PASS", "PASS", "TIMEOUT", "TIMEOUT", "TIMEOUT"]);
    expect(res.timedOut).toBe(true);
  });
  it("orders by rule then element; first duplicate wins; bad parameters tolerated", () => {
    const dup = { ...el({}, "e1"), parameters: [{ parameterIdentity: F, value: "1" }, { parameterIdentity: F, value: null }] };
    const bad = { ...el({}, "e2"), parameters: "no" } as unknown as EvalElement;
    const rows = run([rule({ ruleId: "a" }), rule({ ruleId: "b" })], [dup, bad]).rows;
    expect(rows.map((r) => `${r.ruleId}${r.uniqueId}${r.status}`)).toEqual([
      "ae1PASS", "ae2NOT_APPLICABLE", "be1PASS", "be2NOT_APPLICABLE",
    ]);
  });
  it("treats holes and null elements as having no parameters", () => {
    // Sparse and null entries exercise the malformed-element guarantee.
    const elements = new Array<EvalElement>(1);
    elements.push(null as unknown as EvalElement, el({ [F]: "v" }));
    const rows = run([rule()], elements).rows;
    expect(rows.map((r) => r.reason ?? r.status)).toEqual(["PARAMETER_ABSENT", "PARAMETER_ABSENT", "PASS"]);
  });
  it("keeps all later rules timed out, including invalid and missing-field rules", () => {
    let t = 0;
    const rules = [rule(), rule({ title: "" }), rule({ check: { kind: "REQUIRED", field: G } })];
    const result = run(rules, [el({ [F]: "raw" })], [F], { now: () => t++, budgetMs: 0 });
    expect(result.rows.map((r) => [r.status, r.reason, r.actual])).toEqual([
      ["NOT_EVALUATED", "TIMEOUT", "raw"],
      ["NOT_EVALUATED", "TIMEOUT", "raw"],
      ["NOT_EVALUATED", "TIMEOUT", { absent: true }],
    ]);
    expect(result.timedOut).toBe(true);
  });
  it("reasons exported; UNIQUE singleton passes in a complete snapshot", () => {
    expect(one(rule({ check: { kind: "UNIQUE", field: F } }), { [F]: "a" })?.status).toBe("PASS");
    expect(REASON_CODES).toContain("PARTIAL_SCOPE");
  });
});

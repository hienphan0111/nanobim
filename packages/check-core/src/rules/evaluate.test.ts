import { describe, expect, it } from "vitest";
import { evaluateRuleset, REASON_CODES, type EvalElement, type RuleVersion } from "../index.js";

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
  }
  it("length limit", () => {
    expect(one(p, { [F]: "a".repeat(257) })?.reason).toBe("VALUE_TOO_LONG");
    expect(one(p, { [F]: "a".repeat(256) })?.status).toBe("PASS");
  });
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
  it("UNIQUE is never PASS; reasons exported", () => {
    expect(one(rule({ check: { kind: "UNIQUE", field: F } }), { [F]: "a" })?.status).toBe("NOT_EVALUATED");
    expect(REASON_CODES).toContain("PARTIAL_SCOPE");
  });
});

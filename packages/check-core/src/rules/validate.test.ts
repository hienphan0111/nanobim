import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compilePattern, isSafePattern, validateRule, validateRuleset } from "../index.js";

const GUID = "0a1b2c3d-0000-4000-8000-0123456789ab";
const rule = (over: Record<string, unknown> = {}) => ({
  ruleId: "r1",
  version: 1,
  title: "T",
  message: "M",
  severity: "HIGH",
  check: { kind: "REQUIRED", field: "builtin:ALL_MODEL_MARK" },
  ...over,
});
const set = (over: Record<string, unknown> = {}) => ({
  rulesetId: "s",
  version: 1,
  title: "S",
  rules: [rule()],
  ...over,
});
const codes = (v: unknown) => {
  const r = validateRuleset(v);
  return r.ok ? [] : r.errors.map((e) => `${e.path}:${e.code}`);
};
const strs = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
const pat = (p: string) => codes(set({ rules: [rule({ check: { kind: "PATTERN", field: "builtin:A", pattern: p } })] }));

describe("validateRuleset bounds", () => {
  it("accepts a valid ruleset", () => expect(validateRuleset(set())).toEqual({ ok: true }));
  it("when 5/6", () => {
    const w = (n: number) => Array.from({ length: n }, () => ({ field: "builtin:A", op: "NOT_EMPTY" }));
    expect(codes(set({ rules: [rule({ when: w(5) })] }))).toEqual([]);
    expect(codes(set({ rules: [rule({ when: w(6) })] }))).toEqual(["rules[0].when:WHEN_TOO_MANY"]);
  });
  it("IN values 200/201/0", () => {
    const w = (v: string[]) => set({ rules: [rule({ when: [{ field: "builtin:A", op: "IN", values: v }] })] });
    expect(codes(w(strs(200)))).toEqual([]);
    expect(codes(w(strs(201)))).toEqual(["rules[0].when[0].values:VALUES_OUT_OF_BOUNDS"]);
    expect(codes(w([]))).toEqual(["rules[0].when[0].values:VALUES_OUT_OF_BOUNDS"]);
  });
  it("ENUM allowed 200/201/0", () => {
    const e = (v: string[]) => set({ rules: [rule({ check: { kind: "ENUM", field: "builtin:A", allowed: v } })] });
    expect(codes(e(strs(200)))).toEqual([]);
    expect(codes(e(strs(201)))).toEqual(["rules[0].check.allowed:VALUES_OUT_OF_BOUNDS"]);
    expect(codes(e([]))).toEqual(["rules[0].check.allowed:VALUES_OUT_OF_BOUNDS"]);
  });
  it("rules 100/101/0", () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => rule({ ruleId: `r${i}` }));
    expect(codes(set({ rules: mk(100) }))).toEqual([]);
    expect(codes(set({ rules: mk(101) }))).toEqual(["rules:RULES_OUT_OF_BOUNDS"]);
    expect(codes(set({ rules: [] }))).toEqual(["rules:RULES_OUT_OF_BOUNDS"]);
  });
  it("ruleId 64/65", () => {
    expect(codes(set({ rules: [rule({ ruleId: "a".repeat(64) })] }))).toEqual([]);
    expect(codes(set({ rules: [rule({ ruleId: "a".repeat(65) })] }))).toEqual(["rules[0].ruleId:RULE_ID_INVALID"]);
    expect(codes(set({ rules: [rule({ ruleId: "-a" })] }))).toEqual(["rules[0].ruleId:RULE_ID_INVALID"]);
  });
  it("version", () => {
    expect(codes(set({ version: 1 }))).toEqual([]);
    expect(codes(set({ version: 0 }))).toEqual(["version:VERSION_INVALID"]);
    expect(codes(set({ version: 1.5 }))).toEqual(["version:VERSION_INVALID"]);
    expect(codes(set({ rules: [rule({ version: 0 })] }))).toEqual(["rules[0].version:VERSION_INVALID"]);
    expect(codes(set({ rules: [rule({ version: 1.5 })] }))).toEqual(["rules[0].version:VERSION_INVALID"]);
  });
  it("text and severity", () => {
    expect(codes(set({ rulesetId: " ", title: "" }))).toEqual(["rulesetId:TEXT_EMPTY", "title:TEXT_EMPTY"]);
    expect(codes(set({ rules: [rule({ title: "", message: "" })] }))).toEqual([
      "rules[0].title:TEXT_EMPTY",
      "rules[0].message:TEXT_EMPTY",
    ]);
    expect(codes(set({ rules: [rule({ severity: "BAD" })] }))).toEqual(["rules[0].severity:SEVERITY_INVALID"]);
  });
  it("field format", () => {
    const f = (field: string) => codes(set({ rules: [rule({ check: { kind: "REQUIRED", field } })] }));
    expect(f("builtin:ALL_MODEL_MARK")).toEqual([]);
    expect(f(`shared:${GUID}`)).toEqual([]);
    for (const bad of [`shared:${GUID.toUpperCase()}`, "builtin:mark", "foo"]) {
      expect(f(bad)).toEqual(["rules[0].check.field:FIELD_INVALID"]);
    }
    expect(codes(set({ rules: [rule({ when: [{ field: "foo", op: "EMPTY" }] })] }))).toEqual([
      "rules[0].when[0].field:FIELD_INVALID",
    ]);
  });
  it("duplicate ruleId flags the second only", () => {
    const r = validateRuleset(set({ rules: [rule(), rule()] }));
    expect(r).toEqual({ ok: false, errors: [{ ruleId: "r1", path: "rules[1].ruleId", code: "DUPLICATE_RULE_ID" }] });
  });
  it("never throws on garbage", () => {
    for (const g of [null, undefined, 1, "x", [], {}, set({ rules: "x" }), set({ rules: [null, 3, {}] }), set({ rules: [rule({ when: "x", check: null })] })]) {
      expect(validateRuleset(g).ok).toBe(false);
    }
  });
  it("validateRule is per rule", () => {
    expect(validateRule(rule())).toEqual([]);
    expect(validateRule(rule({ severity: "x" }), 2)[0]?.path).toBe("rules[2].severity");
  });
  it("rejects holes in rules, predicates, and value lists", () => {
    const sparse = new Array<unknown>(1);
    expect(codes(set({ rules: sparse }))).toContain("rules[0].ruleId:RULE_ID_INVALID");
    expect(codes(set({ rules: [rule({ when: sparse })] }))).toContain("rules[0].when[0].op:FIELD_INVALID");
    expect(codes(set({ rules: [rule({ when: [{ field: "builtin:A", op: "IN", values: sparse }] })] }))).toEqual([
      "rules[0].when[0].values:VALUES_OUT_OF_BOUNDS",
    ]);
    expect(codes(set({ rules: [rule({ check: { kind: "ENUM", field: "builtin:A", allowed: sparse } })] }))).toEqual([
      "rules[0].check.allowed:VALUES_OUT_OF_BOUNDS",
    ]);
  });
  it("rejects oversized collections before validating their entries", () => {
    const oversized = Array.from({ length: 100_000 }, () => null);
    expect(codes(set({ rules: oversized }))).toEqual(["rules:RULES_OUT_OF_BOUNDS"]);
    expect(codes(set({ rules: [rule({ when: oversized })] }))).toEqual(["rules[0].when:WHEN_TOO_MANY"]);
  });
  it("reports PATTERN_UNSAFE through the ruleset", () => {
    expect(pat("(ab)+")).toEqual(["rules[0].check.pattern:PATTERN_UNSAFE"]);
    expect(pat("a+")).toEqual([]);
  });
});

describe("pattern grammar", () => {
  it.each(["[A-Z]{1,4}-\\d{1,4}", "(ab|cd)", "(?:x|y)z", "a.b?", "[^0-9]+", "a{2,}", "\\(\\)", "a/b-c", "[\\d.-]+", "\\-", "[\\-a]", "[\\d_]", "a*a*a*a*a*a*a*a*a*a*b"])(
    "accepts %s",
    (p) => expect(isSafePattern(p)).toBe(true),
  );
  it.each([
    "(ab)+",
    "(a)\\1",
    "(?<n>a)",
    "(?<name>a)\\k<name>",
    "a(?=b)",
    "a(?!b)",
    "(?<=a)b",
    "(?<!a)b",
    "a^b",
    "a$",
    "^a",
    "a" + "?".repeat(0) + "a?".repeat(11),
    "a".repeat(201),
    "a{101}",
    "a{2,1}",
    "a{1,101}",
    "[a[b]]",
    "[ab",
    "[z-a]",
    "[a-\\d]",
    "[\\d-z]",
    "a{2}{3}",
    "(ab){2}",
    "\\p{L}",
    "\\b",
    "+a",
    "a++",
    "a+?",
    "(+a)",
    "|*",
    "(a",
    "a)",
    "a{",
    "a{x}",
    "a{}",
    "a{,2}",
    "a{1,2,3}",
    "a{1\n}",
    "a{1,2\r}",
    "[]",
    "a]",
    "a}",
    "\\",
  ])("rejects %s", (p) => {
    expect(isSafePattern(p)).toBe(false);
    expect(pat(p)).toEqual(["rules[0].check.pattern:PATTERN_UNSAFE"]);
  });
  it("accepts 10 quantifiers and exactly 200 chars", () => {
    expect(isSafePattern("a?".repeat(10))).toBe(true);
    expect(isSafePattern("a".repeat(200))).toBe(true);
  });
  it("compiled pattern matches the full string", () => {
    const re = compilePattern("[A-Z]{1,4}-\\d{1,4}")!;
    expect(re.test("AB-12")).toBe(true);
    expect(re.test("ABCDE-1")).toBe(false);
    expect(compilePattern("(ab|cd)")!.test("cd")).toBe(true);
    expect(compilePattern("(ab|cd)")!.test("abcd")).toBe(false);
    expect(compilePattern("a.b?")!.test("ax")).toBe(true);
    expect(compilePattern("a.b?")!.test("axb")).toBe(true);
    expect(compilePattern("a.b?")!.test("a\n")).toBe(false);
    expect(compilePattern("\\-")!.test("-")).toBe(true);
    expect(re.test("xA-1x")).toBe(false);
    expect(compilePattern("(ab)+")).toBeNull();
    expect(compilePattern("[z-a]")).toBeNull();
  });
  it("rejects patterns compiling to more than 2000 states", () => {
    expect(compilePattern("a{0,100}".repeat(9))).not.toBeNull();
    expect(compilePattern("a{0,100}".repeat(9) + "a{0,99}b")).not.toBeNull(); // exactly 2000 states
    expect(compilePattern("a{0,100}".repeat(10))).toBeNull();
  });
  it("matches counted quantifiers at their inclusive bounds", () => {
    for (const pattern of ["a{2}", "a{2,4}", "a{2,}", "a{0002,0004}"]) {
      const matcher = compilePattern(pattern)!;
      expect(matcher.test("a")).toBe(false);
      expect(matcher.test("aa")).toBe(true);
      expect(matcher.test("aaaaa")).toBe(pattern === "a{2,}");
    }
    expect(compilePattern("a{0}")!.test("")).toBe(true);
    expect(compilePattern("a{0}")!.test("a")).toBe(false);
    const hundred = compilePattern("a{100}")!;
    expect(hundred.test("a".repeat(99))).toBe(false);
    expect(hundred.test("a".repeat(100))).toBe(true);
    expect(hundred.test("a".repeat(101))).toBe(false);
  });
  it("matches code points and the specified ASCII and whitespace classes", () => {
    expect(compilePattern(".")!.test("😀")).toBe(true);
    expect(compilePattern("😀{2}")!.test("😀😀")).toBe(true);
    expect(compilePattern("[😀-🙏]")!.test("😁")).toBe(true);
    expect(compilePattern(".")!.test("\r")).toBe(false);
    expect(compilePattern("\\d+")!.test("0123456789")).toBe(true);
    expect(compilePattern("\\d")!.test("١")).toBe(false);
    expect(compilePattern("\\w+")!.test("Az09_")).toBe(true);
    expect(compilePattern("\\w")!.test("é")).toBe(false);
    expect(compilePattern("\\s+")!.test(" \t\n\r\f\v\u00a0")).toBe(true);
    expect(compilePattern("\\s")!.test("\u2003")).toBe(false);
    expect(compilePattern("A")!.test("a")).toBe(false);
  });
  it("runs in linear time on overlapping quantifiers", () => {
    const m = compilePattern("a*a*a*a*a*a*a*a*a*a*b")!;
    const t0 = performance.now();
    for (let k = 0; k < 10; k++) expect(m.test("a".repeat(256))).toBe(false);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(m.test("aaab")).toBe(true);
  });
  it("pattern.ts builds no RegExp from the pattern", () => {
    const src = readFileSync(new URL("./pattern.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/new RegExp\(/);
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BASELINE_RULESET } from "../../../apps/desktop/src/renderer/pages/model-rules-baseline.js";
import { CONTRACTS_DIR, validate } from "./index.js";

type Rec = Record<string, unknown>;
const read = (name: string): Rec =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Rec;

const baseline = read("ruleset-version.baseline.json");
const rules = baseline["rules"] as Rec[];
const FIELD = "builtin:ALL_MODEL_MARK";
const ok = (v: unknown) => validate("ruleset-version", v).ok;
const withRule = (patch: Rec) => ({ ...baseline, rules: [{ ...(rules[0] as Rec), ...patch }] });
const strip = (r: Rec): Rec => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "ruleVersionId"));

describe("ruleset-version", () => {
  it("accepts the baseline example", () => {
    expect(ok(baseline)).toBe(true);
    expect(baseline["source"]).toBe("SYSTEM_BASELINE");
  });

  it("matches BASELINE_RULESET ignoring ruleVersionId", () => {
    expect(baseline["rulesetId"]).toBe(BASELINE_RULESET.rulesetId);
    expect(baseline["version"]).toBe(BASELINE_RULESET.version);
    expect(baseline["title"]).toBe(BASELINE_RULESET.title);
    expect(rules.map(strip)).toEqual(JSON.parse(JSON.stringify(BASELINE_RULESET.rules)));
  });

  it("uses distinct, fixed UUIDs for id and each ruleVersionId", () => {
    const ids = [baseline["id"], ...rules.map((r) => r["ruleVersionId"])];
    expect(new Set(ids).size).toBe(4);
  });

  it.each([
    ["unknown check kind", withRule({ check: { kind: "RANGE", field: FIELD } })],
    ["extra rule member", withRule({ extra: 1 })],
    ["extra check member", withRule({ check: { kind: "REQUIRED", field: FIELD, extra: 1 } })],
    ["REQUIRED with allowed", withRule({ check: { kind: "REQUIRED", field: FIELD, allowed: ["a"] } })],
    ["ENUM without allowed", withRule({ check: { kind: "ENUM", field: FIELD } })],
    ["ENUM with empty allowed", withRule({ check: { kind: "ENUM", field: FIELD, allowed: [] } })],
    ["ENUM with 201 values", withRule({ check: { kind: "ENUM", field: FIELD, allowed: Array.from({ length: 201 }, (_, i) => `v${i}`) } })],
    ["PATTERN longer than 200", withRule({ check: { kind: "PATTERN", field: FIELD, pattern: "a".repeat(201) } })],
    ["PATTERN without pattern", withRule({ check: { kind: "PATTERN", field: FIELD } })],
    ["invalid field", withRule({ check: { kind: "REQUIRED", field: "Mark" } })],
    ["unknown severity", withRule({ severity: "INFO" })],
    ["version 0", withRule({ version: 0 })],
    ["non-integer version", withRule({ version: 1.5 })],
    ["bad ruleId", withRule({ ruleId: "Mark_1" })],
    ["empty title", withRule({ title: "" })],
    ["non-uuid ruleVersionId", withRule({ ruleVersionId: "nope" })],
    ["missing ruleVersionId", { ...baseline, rules: [strip(rules[0] as Rec)] }],
    ["unknown when op", withRule({ when: [{ field: FIELD, op: "LIKE" }] })],
    ["EQUALS without value", withRule({ when: [{ field: FIELD, op: "EQUALS" }] })],
    ["NOT_EMPTY with value", withRule({ when: [{ field: FIELD, op: "NOT_EMPTY", value: "x" }] })],
    ["IN with empty values", withRule({ when: [{ field: FIELD, op: "IN", values: [] }] })],
    ["6 predicates", withRule({ when: Array.from({ length: 6 }, () => ({ field: FIELD, op: "EMPTY" })) })],
    ["no rules", { ...baseline, rules: [] }],
    ["101 rules", { ...baseline, rules: Array.from({ length: 101 }, () => rules[0]) }],
    ["source USER", { ...baseline, source: "USER" }],
    ["unknown member", { ...baseline, extra: 1 }],
    ["empty rulesetId", { ...baseline, rulesetId: "" }],
  ])("rejects %s", (_n, v) => {
    expect(ok(v)).toBe(false);
  });

  it("accepts every when predicate and check kind", () => {
    const when = [
      { field: FIELD, op: "EQUALS", value: "x" },
      { field: "shared:8f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f", op: "IN", values: ["a", "b"] },
      { field: FIELD, op: "NOT_EMPTY" },
      { field: FIELD, op: "EMPTY" },
    ];
    expect(ok(withRule({ when }))).toBe(true);
    expect(ok(withRule({ check: { kind: "ENUM", field: FIELD, allowed: ["a"] } }))).toBe(true);
    expect(ok(withRule({ check: { kind: "PATTERN", field: FIELD, pattern: "a".repeat(200) } }))).toBe(true);
  });
});

describe("ruleset-version-list", () => {
  const list = read("ruleset-version-list.json");
  const okList = (v: unknown) => validate("ruleset-version-list", v).ok;

  it("accepts the example and a continued page", () => {
    expect(okList(list)).toBe(true);
    expect(okList({ ...list, nextCursor: "abc" })).toBe(true);
    expect(okList({ items: [], nextCursor: null })).toBe(true);
  });

  it("rejects a missing nextCursor, a bad item and an unknown member", () => {
    expect(okList({ items: [] })).toBe(false);
    expect(okList({ items: [{ ...baseline, source: "USER" }], nextCursor: null })).toBe(false);
    expect(okList({ ...list, extra: 1 })).toBe(false);
  });
});

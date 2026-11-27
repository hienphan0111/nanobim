import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import snapshotPage from "../../../../../docs/prd/contracts/schemas/snapshot-page.json";
import { REASON_CODES, evaluateRuleset, type EvaluateInput, type Ruleset } from "../../index.js";

interface Row {
  ruleId: string;
  uniqueId: string;
  status: string;
  reason?: string;
}
interface Run {
  status: string;
  reasons: string[];
}
interface Fixture {
  manifest: { hash: string };
  ruleset: Ruleset;
  input: EvaluateInput;
  expected: Row[];
  run: Run;
  partial: { ruleset: Ruleset; input: EvaluateInput; expected: Row[]; run: Run };
  timeout: { clockStep: number; budgetMs: number; expected: Row[]; run: Run };
}

const fx = JSON.parse(readFileSync(new URL("./F-RVT-RULES.json", import.meta.url), "utf8")) as Fixture;

const project = (rows: ReturnType<typeof evaluateRuleset>["rows"]) =>
  rows.map((r) => ({ ruleId: r.ruleId, uniqueId: r.uniqueId, status: r.status, reason: r.reason }));

const stepClock = (step: number) => {
  let t = 0;
  return () => (t += step);
};

const complete = () => evaluateRuleset(fx.ruleset, fx.input, { now: () => 0 });
const partial = () => evaluateRuleset(fx.partial.ruleset, fx.partial.input, { now: () => 0 });
const timeout = () =>
  evaluateRuleset(fx.ruleset, fx.input, { now: stepClock(fx.timeout.clockStep), budgetMs: fx.timeout.budgetMs });

describe("F-RVT-RULES golden fixture", () => {
  it("uses contract-shaped snapshot elements and coverage", () => {
    const ajv = new Ajv2020({ strict: false });
    const validateElements = ajv.compile({ ...snapshotPage.properties.elements, $defs: snapshotPage.$defs });
    const validateCoverage = ajv.compile({ ...snapshotPage.properties.coverage, $defs: snapshotPage.$defs });
    for (const input of [fx.input, fx.partial.input]) {
      expect(validateElements(input.elements), JSON.stringify(validateElements.errors)).toBe(true);
      expect(validateCoverage(input.coverage), JSON.stringify(validateCoverage.errors)).toBe(true);
    }
  });

  it("matches the reviewed fixture payload hash", () => {
    const { manifest, ...payload } = fx;
    expect(createHash("sha256").update(JSON.stringify(payload)).digest("hex")).toBe(manifest.hash);
  });

  it("COMPLETE case", () => {
    const res = complete();
    expect(project(res.rows)).toEqual(fx.expected);
    expect(res.run).toEqual(fx.run);
  });
  it("PARTIAL case", () => {
    const res = partial();
    expect(project(res.rows)).toEqual(fx.partial.expected);
    expect(res.run).toEqual(fx.partial.run);
  });
  it("timeout case", () => {
    const res = timeout();
    expect(res.timedOut).toBe(true);
    expect(project(res.rows)).toEqual(fx.timeout.expected);
    expect(res.run).toEqual(fx.timeout.run);
  });

  it("never reports PASS for missing field, invalid rule or timeout", () => {
    const rows = [...project(complete().rows), ...project(timeout().rows)];
    const risky = rows.filter(
      (r) => r.ruleId === "r-ghost" || r.ruleId === "r-unsafe" || r.reason === "TIMEOUT",
    );
    expect(risky.length).toBeGreaterThan(0);
    expect(risky.every((r) => r.status !== "PASS")).toBe(true);
    for (const r of fx.timeout.expected.filter((x) => x.reason === "TIMEOUT")) expect(r.status).toBe("NOT_EVALUATED");
    expect(rows.filter((r) => r.ruleId === "r-ghost" && r.reason !== "TIMEOUT").every((r) => r.reason === "FIELD_NOT_IN_SNAPSHOT")).toBe(true);
    expect(rows.filter((r) => r.ruleId === "r-unsafe" && r.reason !== "TIMEOUT").every((r) => r.reason === "RULE_INVALID")).toBe(true);
  });

  it("fixture covers every status and every reason code", () => {
    const all = [...fx.expected, ...fx.partial.expected, ...fx.timeout.expected];
    const statuses = new Set(all.map((r) => r.status));
    for (const s of ["PASS", "FAIL", "NOT_APPLICABLE", "NOT_EVALUATED"]) expect(statuses.has(s), s).toBe(true);
    const reasons = new Set(all.map((r) => r.reason));
    for (const code of REASON_CODES) expect(reasons.has(code), code).toBe(true);
  });
});

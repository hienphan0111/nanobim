import { describe, expect, it, vi } from "vitest";
import { evaluateRuleset, type EvalElement, type RuleVersion } from "../index.js";

describe("perf", () => {
  it("10k elements x 100 rules, frozen clock, no wall time", () => {
    const spy = vi.spyOn(Date, "now");
    const fields = ["builtin:A", "builtin:B", "builtin:C", "builtin:D"];
    const checks = [
      (f: string) => ({ kind: "REQUIRED", field: f }),
      (f: string) => ({ kind: "ENUM", field: f, allowed: ["a", "b"] }),
      (f: string) => ({ kind: "PATTERN", field: f, pattern: "^[A-Z]-[0-9]+$" }),
      (f: string) => ({ kind: "UNIQUE", field: f }),
    ];
    const rules = Array.from({ length: 100 }, (_, i) => ({
      ruleId: `r${i}`,
      version: 1,
      title: "T",
      message: "M",
      severity: "LOW",
      check: checks[i % 4]!(fields[i % 4]!),
    })) as RuleVersion[];
    const elements: EvalElement[] = Array.from({ length: 10000 }, (_, i) => ({
      uniqueId: `e${i}`,
      documentKey: "d",
      linkInstancePath: null,
      parameters: fields.map((f, k) => ({ parameterIdentity: f, value: k === 1 ? "a" : `A-${i % 5000}` })),
    }));
    const res = evaluateRuleset(
      { rulesetId: "s", version: 1, title: "S", rules },
      { snapshotState: "COMPLETE", fields, coverage: {}, elements },
      { now: () => 0 },
    );
    expect(res.rows).toHaveLength(1_000_000);
    expect(res.timedOut).toBe(false);
    expect(res.run.reasons).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });
});

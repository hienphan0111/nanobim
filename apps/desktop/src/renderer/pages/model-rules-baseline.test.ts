import { describe, expect, it } from "vitest";
import { evaluateRuleset, validateRuleset, type EvalElement } from "@mach-bim/check-core";
import { BASELINE_RULESET } from "./model-rules-baseline";

describe("BASELINE_RULESET", () => {
  it("is valid and frozen", () => {
    expect(validateRuleset(BASELINE_RULESET).ok).toBe(true);
    expect(Object.isFrozen(BASELINE_RULESET)).toBe(true);
    expect(Object.isFrozen(BASELINE_RULESET.rules[2]?.check)).toBe(true);
  });
  it("has the decided identity and rules", () => {
    expect(BASELINE_RULESET.rulesetId).toBe("co-ban");
    expect(BASELINE_RULESET.version).toBe(1);
    expect(BASELINE_RULESET.title).toBe("Bộ quy tắc cơ bản");
    expect(BASELINE_RULESET.rules.map((r) => [r.ruleId, r.check.kind, r.severity, r.title])).toEqual([
      ["mark-bat-buoc", "REQUIRED", "HIGH", "Mark không được để trống"],
      ["mark-khong-trung", "UNIQUE", "HIGH", "Mark không được trùng"],
      ["mark-dinh-dang", "PATTERN", "MEDIUM", "Mark theo dạng ABC-123"],
    ]);
    for (const r of BASELINE_RULESET.rules) {
      expect(r.check.field).toBe("builtin:ALL_MODEL_MARK");
      expect(r.message.length).toBeGreaterThan(0);
    }
    const p = BASELINE_RULESET.rules[2]?.check;
    expect(p && p.kind === "PATTERN" ? p.pattern : "").toBe("[A-Z]{1,4}-\\d{1,4}");
  });
});

describe("README example: Mark A-1, A-1, abc, blank", () => {
  const F = "builtin:ALL_MODEL_MARK";
  const el = (uniqueId: string, value: unknown): EvalElement => ({
    uniqueId,
    documentKey: "d",
    linkInstancePath: null,
    parameters: [{ parameterIdentity: F, value }],
  });
  const elements = [el("e1", "A-1"), el("e2", "A-1"), el("e3", "abc"), el("e4", "")];
  const run = (state: "COMPLETE" | "PARTIAL", fields: string[] = [F]) =>
    evaluateRuleset(BASELINE_RULESET, { snapshotState: state, fields, coverage: { n: 1 }, elements }, { now: () => 0 });
  const rowsOf = (rows: ReturnType<typeof run>["rows"], ruleId: string) => rows.filter((r) => r.ruleId === ruleId);

  it("gives the FAIL rows documented in revit-addin/README.md", () => {
    const { rows } = run("COMPLETE");
    const unique = rowsOf(rows, "mark-khong-trung");
    expect(unique.filter((r) => r.status === "FAIL").map((r) => [r.uniqueId, r.relatedUniqueIds])).toEqual([
      ["e1", ["e2"]],
      ["e2", ["e1"]],
    ]);
    const pattern = rowsOf(rows, "mark-dinh-dang");
    expect(pattern.filter((r) => r.status === "FAIL").map((r) => r.uniqueId)).toEqual(["e3"]);
    expect(pattern.find((r) => r.uniqueId === "e4")?.status).toBe("NOT_APPLICABLE");
    const required = rowsOf(rows, "mark-bat-buoc");
    expect(required.filter((r) => r.status === "FAIL").map((r) => r.uniqueId)).toEqual(["e4"]);
  });

  it("PARTIAL turns UNIQUE singletons into NOT_EVALUATED", () => {
    const unique = rowsOf(run("PARTIAL").rows, "mark-khong-trung");
    expect(unique.map((r) => [r.uniqueId, r.status])).toEqual([
      ["e1", "FAIL"],
      ["e2", "FAIL"],
      ["e3", "NOT_EVALUATED"],
      ["e4", "NOT_APPLICABLE"],
    ]);
  });

  it("evaluates no rule when the Mark field is missing", () => {
    const { rows } = run("COMPLETE", []);
    expect(rows.every((r) => r.status === "NOT_EVALUATED")).toBe(true);
  });
});

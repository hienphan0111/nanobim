import { describe, expect, it } from "vitest";
import { validateRuleset } from "@mach-bim/check-core";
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

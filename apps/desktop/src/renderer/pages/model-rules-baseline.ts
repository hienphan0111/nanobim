import type { Ruleset } from "@mach-bim/check-core";

const MARK = "builtin:ALL_MODEL_MARK";

export const BASELINE_RULESET: Ruleset = Object.freeze({
  rulesetId: "co-ban",
  version: 1,
  title: "Bộ quy tắc cơ bản",
  rules: Object.freeze([
    Object.freeze({
      ruleId: "mark-bat-buoc",
      version: 1,
      title: "Mark không được để trống",
      message: "Phần tử chưa có Mark.",
      severity: "HIGH",
      check: Object.freeze({ kind: "REQUIRED", field: MARK }),
    }),
    Object.freeze({
      ruleId: "mark-khong-trung",
      version: 1,
      title: "Mark không được trùng",
      message: "Mark bị trùng với phần tử khác.",
      severity: "HIGH",
      check: Object.freeze({ kind: "UNIQUE", field: MARK }),
    }),
    Object.freeze({
      ruleId: "mark-dinh-dang",
      version: 1,
      title: "Mark theo dạng ABC-123",
      message: "Mark không theo dạng ABC-123.",
      severity: "MEDIUM",
      check: Object.freeze({ kind: "PATTERN", field: MARK, pattern: "[A-Z]{1,4}-\\d{1,4}" }),
    }),
  ]),
});

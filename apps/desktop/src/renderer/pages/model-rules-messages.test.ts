import { describe, expect, it } from "vitest";
import { FINDING_SEVERITIES, FINDING_STATUSES, REASON_CODES } from "@mach-bim/check-core";
import { modelRulesMessages as m } from "./model-rules-messages";

function flatten(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (typeof v === "function") {
    /* parametrised, sampled below */
  } else if (v && typeof v === "object") for (const x of Object.values(v)) flatten(x, out);
  return out;
}

describe("modelRulesMessages", () => {
  it("covers every enum value", () => {
    for (const s of FINDING_STATUSES) expect(m.statusHeaders[s].length).toBeGreaterThan(0);
    for (const s of FINDING_SEVERITIES) expect(m.severityText[s].length).toBeGreaterThan(0);
    for (const r of REASON_CODES) expect(m.rowReasons[r].length).toBeGreaterThan(0);
    for (const r of ["SNAPSHOT_PARTIAL", "TIMEOUT"] as const) expect(m.runReasons[r].length).toBeGreaterThan(0);
  });
  it("renders decided strings", () => {
    expect(m.localBanner("09:05")).toBe("Kết quả kiểm tra cục bộ trên snapshot lúc 09:05, chưa được lưu.");
    expect(m.noFailures(12)).toBe("Không phát hiện lỗi trong 12 lượt kiểm tra.");
    expect(m.sectionTitle).toBe("Kiểm tra theo quy tắc");
    expect(m.run).toBe("Kiểm tra");
    expect(m.nullValue).toBe("—");
    expect(m.missingParameter).toBe("Không có tham số");
    expect(m.filterAll).toBe("Tất cả");
    expect(m.noneEvaluated).toBe("Chưa đánh giá được quy tắc nào. Kiểm tra các field đã đọc.");
    expect(m.statusHeaders).toEqual({ PASS: "Đạt", FAIL: "Lỗi", NOT_APPLICABLE: "Không áp dụng", NOT_EVALUATED: "Chưa đánh giá" });
  });
  it("joins partial reasons with '; ' in order", () => {
    expect(m.partialBanner(["SNAPSHOT_PARTIAL"])).toMatch(/^Kết quả chưa đầy đủ: .+\.$/);
    expect(m.partialBanner(["SNAPSHOT_PARTIAL", "TIMEOUT"])).toBe(
      `Kết quả chưa đầy đủ: ${m.runReasons.SNAPSHOT_PARTIAL}; ${m.runReasons.TIMEOUT}.`,
    );
  });
  it("describes expected values", () => {
    expect(m.expectedText({ kind: "REQUIRED" })).not.toBe("");
    expect(m.expectedText({ kind: "UNIQUE" })).not.toBe("");
    expect(m.expectedText({ kind: "ENUM", allowed: ["A", "B"] })).toContain("A, B");
    expect(m.expectedText({ kind: "PATTERN", pattern: "[A-Z]-\\d" })).toContain('"[A-Z]-\\d"');
  });
  it("never claims overall success; 'đạt' only as PASS header", () => {
    const all = [
      ...flatten(m),
      m.localBanner("09:05"),
      m.noFailures(3),
      m.partialBanner(["SNAPSHOT_PARTIAL", "TIMEOUT"]),
      m.expectedText({ kind: "REQUIRED" }),
      m.expectedText({ kind: "ENUM", allowed: ["x"] }),
      m.expectedText({ kind: "PATTERN", pattern: "x" }),
      m.expectedText({ kind: "UNIQUE" }),
    ].map((s) => s.toLowerCase());
    expect(all.filter((s) => s.includes("đạt toàn bộ"))).toEqual([]);
    expect(all.filter((s) => s.includes("đạt"))).toEqual(["đạt"]);
  });
});

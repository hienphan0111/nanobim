import { describe, expect, it } from "vitest";
import { checkRunBanner, checkRunErrorMessage, checkRunMessages, findingReasonText } from "./check-run-messages";
import { modelRulesMessages } from "./model-rules-messages";

describe("check-run messages", () => {
  it("labels every job state in Vietnamese", () => {
    for (const s of ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "SUCCEEDED", "PARTIAL", "FAILED", "CANCELLED"] as const) {
      expect(checkRunMessages.jobState(s).length).toBeGreaterThan(0);
    }
  });

  it("maps known codes and falls back to a generic message", () => {
    expect(checkRunErrorMessage("CHECK_SNAPSHOT_STALE")).toMatch(/Snapshot/);
    expect(checkRunErrorMessage("VALIDATION_FAILED")).not.toBe(checkRunErrorMessage("NOT_FOUND"));
    expect(checkRunErrorMessage("CANCEL_FORBIDDEN")).toBe("Bạn không có quyền hủy");
    const generic = checkRunErrorMessage("SOMETHING_NEW");
    expect(checkRunErrorMessage("toString")).toBe(generic);
    expect(generic).not.toContain("SOMETHING_NEW");
  });

  it("banners only non-complete terminal states", () => {
    expect(checkRunBanner("PARTIAL")).toBe("Kết quả chưa đầy đủ — đây không phải lần quét hoàn chỉnh");
    expect(checkRunBanner("FAILED")).not.toBeNull();
    expect(checkRunBanner("CANCELLED")).not.toBeNull();
    for (const s of ["QUEUED", "RUNNING", "CANCEL_REQUESTED", "SUCCEEDED"] as const) expect(checkRunBanner(s)).toBeNull();
  });

  it("reuses the model-rules row reasons", () => {
    expect(findingReasonText("PARAMETER_ABSENT")).toBe(modelRulesMessages.rowReasons.PARAMETER_ABSENT);
    expect(findingReasonText(undefined)).toBe("");
    expect(findingReasonText("nope")).toBe("");
  });
});

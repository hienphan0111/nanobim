import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  checkRunBanner,
  checkRunErrorMessage,
  checkRunMessages,
  checkRunSectionMessages,
  findingReasonText,
} from "./check-run-messages";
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

describe("revit-addin/README.md server check section", () => {
  const readme = readFileSync(new URL("../../../../../revit-addin/README.md", import.meta.url), "utf8");
  const start = readme.indexOf("### Kiểm tra trên server");
  const section = readme.slice(start, readme.indexOf("\n## ", start));
  const m = checkRunSectionMessages;

  it("quotes the exact UI labels and the PARTIAL banner", () => {
    expect(start).toBeGreaterThan(-1);
    const strings = [
      m.title,
      m.localLabel,
      m.starting,
      m.noSnapshot,
      m.cancel,
      m.runLabel,
      m.summaryCaption,
      m.findingsCaption,
      m.statusFilter,
      m.loadMore,
      m.filterNotEvaluated,
      m.rulesetSummary("{tên}", 0).replace("0", "{n}"),
      m.progress(0).replace("0", "{n}"),
      checkRunMessages.partialBanner,
      checkRunMessages.jobState("QUEUED"),
      checkRunMessages.jobState("RUNNING"),
      checkRunMessages.jobState("SUCCEEDED"),
      checkRunMessages.jobState("CANCEL_REQUESTED"),
      checkRunMessages.jobState("CANCELLED"),
      checkRunMessages.jobState("FAILED"),
      checkRunErrorMessage("CHECK_SNAPSHOT_STALE"),
      checkRunErrorMessage("CANCEL_FORBIDDEN"),
      findingReasonText("PARTIAL_SCOPE"),
    ];
    for (const s of strings) expect(section).toContain(`"${s}"`);
  });

  it("states the viewer-cannot-cancel limitation and restart resume", () => {
    expect(section).toContain("`model.read`");
    expect(section).toContain("`member.write`");
    expect(section).toMatch(/khởi động lại/);
    expect(section).toMatch(/không bao giờ bắt đầu hai lần/);
  });
});

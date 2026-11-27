import { describe, expect, it } from "vitest";
import { snapshotPublishErrorMessage, snapshotPublishSuccessLines } from "./snapshot-publish-messages";
import { snapshotErrorMessage } from "./snapshot-messages";

describe("snapshot publish messages", () => {
  it("maps codes", () => {
    expect(snapshotPublishErrorMessage("NOT_FOUND")).toBe("Snapshot đã hết hạn trên máy, hãy đọc lại.");
    expect(snapshotPublishErrorMessage("SNAPSHOT_STALE")).toBe("Snapshot không còn dùng được, hãy đọc lại.");
    expect(snapshotPublishErrorMessage("VALIDATION_FAILED")).toBe("Dữ liệu snapshot không hợp lệ.");
    expect(snapshotPublishErrorMessage("WAT")).toBe(snapshotErrorMessage("UNKNOWN"));
  });
  it("labels PARTIAL", () => {
    expect(snapshotPublishSuccessLines(5, "COMPLETE")).toEqual(["Đã lưu snapshot lên server (5 phần tử)"]);
    expect(snapshotPublishSuccessLines(5, "PARTIAL")).toEqual([
      "Đã lưu snapshot lên server (5 phần tử)",
      "Snapshot chưa đủ (PARTIAL)",
    ]);
  });
});

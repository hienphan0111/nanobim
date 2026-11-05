import { describe, expect, it } from "vitest";
import { revitConnectionMessages } from "./revit-connection-messages";
import { snapshotErrorMessage, snapshotMessages, type SnapshotErrorKind } from "./snapshot-messages";

const ALL: Record<SnapshotErrorKind, true> = {
  CONTEXT_MISMATCH: true,
  SNAPSHOT_STALE: true,
  REVIT_BUSY: true,
  SCOPE_UNSUPPORTED: true,
  LOCAL_HANDSHAKE_REQUIRED: true,
  DEVICE_NOT_ENROLLED: true,
  NOT_FOUND: true,
  CURSOR_INVALID: true,
  AGENT_UNAVAILABLE: true,
  SIGNED_OUT: true,
  INVALID: true,
  UNKNOWN: true,
};

describe("snapshotMessages", () => {
  it("maps all 12 error kinds to non-empty strings", () => {
    const kinds = Object.keys(ALL) as SnapshotErrorKind[];
    expect(kinds).toHaveLength(12);
    for (const k of kinds) expect(snapshotErrorMessage(k).length).toBeGreaterThan(0);
  });

  it("reuses revitConnectionMessages and stale text", () => {
    expect(snapshotErrorMessage("DEVICE_NOT_ENROLLED")).toBe(revitConnectionMessages.deviceNotEnrolled);
    expect(snapshotErrorMessage("AGENT_UNAVAILABLE")).toBe(revitConnectionMessages.agentUnavailable);
    expect(snapshotErrorMessage("SIGNED_OUT")).toBe(revitConnectionMessages.signedOut);
    expect(snapshotErrorMessage("INVALID")).toBe(revitConnectionMessages.invalid);
    expect(snapshotErrorMessage("UNKNOWN")).toBe(revitConnectionMessages.unknown);
    expect(snapshotErrorMessage("SNAPSHOT_STALE")).toBe(snapshotMessages.stale);
  });

  it("uses the decided wordings", () => {
    expect(snapshotErrorMessage("SCOPE_UNSUPPORTED")).toBe("Phạm vi này chưa được hỗ trợ.");
    expect(snapshotErrorMessage("CURSOR_INVALID")).toBe("Không đọc tiếp được snapshot. Chạy lại.");
    expect(snapshotErrorMessage("REVIT_BUSY")).toBe("Revit đang đọc một snapshot khác. Thử lại sau ít giây.");
    expect(snapshotErrorMessage("NOT_FOUND")).toBe("Snapshot đã hết hạn. Chạy lại.");
  });

  it("formats counters", () => {
    expect(snapshotMessages.page(1, 3)).toBe("Trang 1/3");
    expect(snapshotMessages.reading(5, 20)).toBe("Đang đọc 5/20 phần tử…");
    expect(snapshotMessages.complete(7)).toBe("Đã đọc đủ 7 phần tử.");
    expect(snapshotMessages.fieldInvalid(3, "x")).toContain("3");
    expect(snapshotMessages.metadata(1, 2, { expected: 9, read: 8, failed: 1, unsupported: 0 })).toContain("9");
  });

  it("partial never claims completeness", () => {
    for (const [r, e, f] of [[5, 20, 15], [20, 20, 0], [20, 20, 3], [0, 0, 0]] as const) {
      const text = snapshotMessages.partial(r, e, f);
      // The mandated wording "chưa đầy đủ" legitimately contains "đủ"; strip it, then no "đủ" may remain.
      expect(text.replace("chưa đầy đủ", "")).not.toContain("đủ");
      expect(text).not.toContain("Đã đọc đủ");
      expect(text).toContain("chưa đầy đủ");
    }
  });
});

import { describe, expect, it } from "vitest";
import { focusErrorMessage, focusSuccessLines } from "./focus-messages";
import { captureErrorMessage } from "./capture-messages";
import { snapshotErrorMessage } from "./snapshot-messages";

describe("focus messages", () => {
  it("builds success and warning lines in reply order, ignoring unknown", () => {
    expect(focusSuccessLines("L1", 2, ["MODEL_CHANGED_SINCE_CAPTURE", "WAT", "ELEMENTS_NOT_FOUND", "CAMERA_NOT_RESTORED"])).toEqual([
      "Đã mở view L1 trong Revit, chọn 2 phần tử.",
      "Model đã thay đổi từ lúc chụp; kiểm tra lại vị trí.",
      "Một số phần tử đã chụp không còn trong model.",
      "Chưa khôi phục được góc nhìn 3D; đã mở đúng view.",
    ]);
    expect(focusSuccessLines("L1", 0, ["toString"])).toHaveLength(1);
  });

  it.each([
    ["CONTEXT_MISMATCH", "Chuyển sang model này trong Revit rồi thử lại."],
    ["SNAPSHOT_STALE", "Model vừa thay đổi. Thử lại."],
    ["FOCUS_FAILED", "View đã chụp không còn trong model hoặc không mở được."],
    ["NOT_FOUND", "Ảnh chụp đã hết hạn. Chụp lại."],
  ])("maps %s", (code, text) => expect(focusErrorMessage(code)).toBe(text));

  it("reuses f77 and fallback texts", () => {
    expect(focusErrorMessage("REVIT_BUSY")).toBe(captureErrorMessage("REVIT_BUSY"));
    expect(focusErrorMessage("DEADLINE_EXCEEDED")).toBe(captureErrorMessage("DEADLINE_EXCEEDED"));
    expect(focusErrorMessage("AGENT_UNAVAILABLE")).toBe(snapshotErrorMessage("AGENT_UNAVAILABLE"));
    expect(focusErrorMessage("CAPABILITY_NOT_ENABLED")).toBe(snapshotErrorMessage("SIGNED_OUT"));
    expect(focusErrorMessage("WHATEVER")).toBe(snapshotErrorMessage("UNKNOWN"));
  });
});

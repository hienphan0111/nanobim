import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { captureErrorMessage, captureMessages, type CaptureErrorKind } from "./capture-messages";
import { revitConnectionMessages } from "./revit-connection-messages";
import { snapshotErrorMessage } from "./snapshot-messages";

describe("captureMessages", () => {
  it("uses the decided labels", () => {
    expect(captureMessages.sectionTitle).toBe("Chụp view");
    expect(captureMessages.button).toBe("Chụp view");
    expect(captureMessages.busy).toBe("Đang chụp…");
    expect(captureMessages.activeView("A")).toBe("View đang mở: A");
    expect(captureMessages.noActiveView).toBe("Mở model này và một view trong Revit để chụp.");
    expect(captureMessages.includeSelection).toBe("Kèm phần tử đang chọn");
    expect(captureMessages.alt("A")).toBe("Ảnh chụp view A");
    expect(captureMessages.notUploaded).toBe("Chưa lưu lên máy chủ.");
  });

  it("maps every error kind to its exact text", () => {
    const exact: Partial<Record<CaptureErrorKind, string>> = {
      SNAPSHOT_STALE: "Model đã thay đổi trong lúc chụp. Chụp lại.",
      CONTEXT_MISMATCH: "View hoặc model đang mở đã đổi. Chọn lại rồi chụp.",
      DEADLINE_EXCEEDED: "Revit phản hồi quá lâu. Thử lại.",
      CAPTURE_FAILED: "Không chụp được view này. Thử một view khác.",
      NOT_FOUND: "Ảnh chụp đã hết hạn. Chụp lại.",
    };
    for (const [k, v] of Object.entries(exact)) expect(captureErrorMessage(k as CaptureErrorKind)).toBe(v);
    // Each quoted string is literally present in the source.
    const src = readFileSync(new URL("./capture-messages.ts", import.meta.url), "utf8");
    for (const v of Object.values(exact)) expect(src).toContain(`"${v}"`);
  });

  it("reuses the snapshot and connection texts", () => {
    expect(captureErrorMessage("REVIT_BUSY")).toBe(snapshotErrorMessage("REVIT_BUSY"));
    expect(captureErrorMessage("SCOPE_UNSUPPORTED")).toBe(snapshotErrorMessage("SCOPE_UNSUPPORTED"));
    expect(captureErrorMessage("LOCAL_HANDSHAKE_REQUIRED")).toBe(snapshotErrorMessage("LOCAL_HANDSHAKE_REQUIRED"));
    expect(captureErrorMessage("DEVICE_NOT_ENROLLED")).toBe(revitConnectionMessages.deviceNotEnrolled);
    expect(captureErrorMessage("AGENT_UNAVAILABLE")).toBe(revitConnectionMessages.agentUnavailable);
    expect(captureErrorMessage("SIGNED_OUT")).toBe(revitConnectionMessages.signedOut);
    expect(captureErrorMessage("INVALID")).toBe(revitConnectionMessages.invalid);
    expect(captureErrorMessage("UNKNOWN")).toBe(revitConnectionMessages.unknown);
  });
});

describe("revit-addin/README.md capture section", () => {
  const readme = readFileSync(new URL("../../../../../revit-addin/README.md", import.meta.url), "utf8");
  const start = readme.indexOf("## Chụp view trên Revit thật");
  const section = readme.slice(start, readme.indexOf("## Out of scope", start));

  it("quotes the exact UI strings", () => {
    expect(start).toBeGreaterThan(-1);
    const strings = [
      captureMessages.button,
      captureMessages.notUploaded,
      captureMessages.noActiveView,
      captureErrorMessage("CONTEXT_MISMATCH"),
      captureErrorMessage("SNAPSHOT_STALE"),
      captureErrorMessage("CAPTURE_FAILED"),
    ];
    for (const s of strings) expect(section).toContain(`"${s}"`);
  });

  it("names the captures directory and the purge on start", () => {
    expect(section).toContain("<agent data dir>\\captures\\<workId>");
    expect(section).toMatch(/khởi động/);
  });
});

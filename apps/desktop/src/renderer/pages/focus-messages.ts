import { captureErrorMessage } from "./capture-messages";
import { snapshotErrorMessage, type SnapshotErrorKind } from "./snapshot-messages";

export const focusMessages = {
  button: "Mở lại trong Revit",
  busy: "Đang mở trong Revit…",
  success: (name: string, count: number) => `Đã mở view ${name} trong Revit, chọn ${count} phần tử.`,
} as const;

const WARNINGS: Readonly<Record<string, string>> = {
  ELEMENTS_NOT_FOUND: "Một số phần tử đã chụp không còn trong model.",
  CAMERA_NOT_RESTORED: "Chưa khôi phục được góc nhìn 3D; đã mở đúng view.",
  MODEL_CHANGED_SINCE_CAPTURE: "Model đã thay đổi từ lúc chụp; kiểm tra lại vị trí.",
};

/** Success line followed by one line per known warning, in reply order. Unknown warnings are dropped. */
export function focusSuccessLines(name: string, selectedCount: number, warnings: readonly string[]): string[] {
  const lines: string[] = [focusMessages.success(name, selectedCount)];
  for (const w of warnings) {
    if (Object.hasOwn(WARNINGS, w)) lines.push(WARNINGS[w]!);
  }
  return lines;
}

/** Maps an error code (or a client-side failure kind) to a Vietnamese message. */
export function focusErrorMessage(code: string): string {
  switch (code) {
    case "CONTEXT_MISMATCH":
      return "Chuyển sang model này trong Revit rồi thử lại.";
    case "SNAPSHOT_STALE":
      return "Model vừa thay đổi. Thử lại.";
    case "FOCUS_FAILED":
      return "View đã chụp không còn trong model hoặc không mở được.";
    case "NOT_FOUND":
      return "Ảnh chụp đã hết hạn. Chụp lại.";
    case "REVIT_BUSY":
    case "DEADLINE_EXCEEDED":
      return captureErrorMessage(code);
    case "CAPABILITY_NOT_ENABLED":
      return snapshotErrorMessage("SIGNED_OUT");
    case "SCOPE_UNSUPPORTED":
    case "LOCAL_HANDSHAKE_REQUIRED":
    case "DEVICE_NOT_ENROLLED":
    case "AGENT_UNAVAILABLE":
    case "INVALID":
    case "SIGNED_OUT":
      return snapshotErrorMessage(code satisfies SnapshotErrorKind);
    default:
      return snapshotErrorMessage("UNKNOWN");
  }
}

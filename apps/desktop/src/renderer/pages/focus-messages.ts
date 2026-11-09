import { captureErrorMessage } from "./capture-messages";
import { snapshotErrorMessage, type SnapshotErrorKind } from "./snapshot-messages";

export const focusMessages = {
  button: "Mở lại trong Revit",
  busy: "Đang mở…",
  success: (name: string, count: number) => `Đã mở view ${name} trong Revit, chọn ${count} phần tử.`,
  successNoName: (count: number) => `Đã mở view trong Revit, chọn ${count} phần tử.`,
} as const;

export type FocusMessageVariant = "capture" | "issue";

const ISSUE_WARNINGS: Readonly<Record<string, string>> = {
  MODEL_CHANGED_SINCE_CAPTURE: "Model có thể đã thay đổi từ lúc chụp; kiểm tra lại vị trí.",
};
const ISSUE_ERRORS: Readonly<Record<string, string>> = {
  CONTEXT_MISMATCH: "Mở model của issue này trong Revit rồi thử lại.",
  SCOPE_UNSUPPORTED: "Chưa mở được loại vị trí này trong Revit.",
  // Maintainer decision (#520 comment): the f78 "expired capture" text does not fit a server viewpoint.
  NOT_FOUND: "Không tìm thấy vị trí đã lưu của issue này.",
};

const WARNINGS: Readonly<Record<string, string>> = {
  ELEMENTS_NOT_FOUND: "Một số phần tử đã chụp không còn trong model.",
  CAMERA_NOT_RESTORED: "Chưa khôi phục được góc nhìn 3D; đã mở đúng view.",
  MODEL_CHANGED_SINCE_CAPTURE: "Model đã thay đổi từ lúc chụp; kiểm tra lại vị trí.",
};

/** Success line followed by one line per known warning, in reply order. Unknown warnings are dropped. */
export function focusSuccessLines(
  name: string | undefined,
  selectedCount: number,
  warnings: readonly string[],
  variant: FocusMessageVariant = "capture",
): string[] {
  const lines: string[] = [
    name === undefined ? focusMessages.successNoName(selectedCount) : focusMessages.success(name, selectedCount),
  ];
  for (const w of warnings) {
    if (variant === "issue" && Object.hasOwn(ISSUE_WARNINGS, w)) lines.push(ISSUE_WARNINGS[w]!);
    else if (Object.hasOwn(WARNINGS, w)) lines.push(WARNINGS[w]!);
  }
  return lines;
}

/** Maps an error code (or a client-side failure kind) to a Vietnamese message. */
export function focusErrorMessage(code: string, variant: FocusMessageVariant = "capture"): string {
  if (variant === "issue" && Object.hasOwn(ISSUE_ERRORS, code)) return ISSUE_ERRORS[code]!;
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

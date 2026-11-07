import { snapshotErrorMessage, type SnapshotErrorKind } from "./snapshot-messages";

export type CaptureErrorKind =
  | "SNAPSHOT_STALE"
  | "CONTEXT_MISMATCH"
  | "REVIT_BUSY"
  | "DEADLINE_EXCEEDED"
  | "CAPTURE_FAILED"
  | "NOT_FOUND"
  | "SCOPE_UNSUPPORTED"
  | "LOCAL_HANDSHAKE_REQUIRED"
  | "DEVICE_NOT_ENROLLED"
  | "AGENT_UNAVAILABLE"
  | "SIGNED_OUT"
  | "INVALID"
  | "UNKNOWN";

export const captureMessages = {
  sectionTitle: "Chụp view",
  button: "Chụp view",
  busy: "Đang chụp…",
  activeView: (name: string) => `View đang mở: ${name}`,
  noActiveView: "Mở model này và một view trong Revit để chụp.",
  includeSelection: "Kèm phần tử đang chọn",
  alt: (name: string) => `Ảnh chụp view ${name}`,
  issueButton: "Tạo issue từ ảnh này",
  issueImageAlt: "Ảnh chụp sẽ đính kèm issue",
  issueSource: (model: string, view: string) => `Nguồn: model ${model}, view ${view}`,
  issueRetry: "Thử lại",
  issueOpen: "Mở issue",
  issueCancel: "Hủy",
  captured: (name: string) => `Đã chụp view ${name}.`,
  notUploaded: "Chưa lưu lên máy chủ.",
  capturedAtLabel: "Chụp lúc",
  viewLabel: "View",
  elementCountLabel: "Số phần tử",
  sha256Label: "SHA-256",
} as const;

export function captureErrorMessage(kind: CaptureErrorKind): string {
  switch (kind) {
    case "SNAPSHOT_STALE":
      return "Model đã thay đổi trong lúc chụp. Chụp lại.";
    case "CONTEXT_MISMATCH":
      return "View hoặc model đang mở đã đổi. Chọn lại rồi chụp.";
    case "DEADLINE_EXCEEDED":
      return "Revit phản hồi quá lâu. Thử lại.";
    case "CAPTURE_FAILED":
      return "Không chụp được view này. Thử một view khác.";
    case "NOT_FOUND":
      return "Ảnh chụp đã hết hạn. Chụp lại.";
    case "REVIT_BUSY":
    case "SCOPE_UNSUPPORTED":
    case "LOCAL_HANDSHAKE_REQUIRED":
    case "DEVICE_NOT_ENROLLED":
    case "AGENT_UNAVAILABLE":
    case "SIGNED_OUT":
    case "INVALID":
    case "UNKNOWN":
      return snapshotErrorMessage(kind satisfies SnapshotErrorKind);
  }
}

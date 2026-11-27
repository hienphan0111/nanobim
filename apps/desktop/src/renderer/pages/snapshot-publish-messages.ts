import { snapshotErrorMessage } from "./snapshot-messages";

export const snapshotPublishMessages = {
  button: "Lưu snapshot lên server",
  publishing: "Đang lưu…",
  success: (count: number) => `Đã lưu snapshot lên server (${count} phần tử)`,
  partial: "Snapshot chưa đủ (PARTIAL)",
} as const;

/** Success line, followed by the PARTIAL label when the server snapshot is not complete. */
export function snapshotPublishSuccessLines(count: number, state: string): string[] {
  const lines = [snapshotPublishMessages.success(count)];
  if (state === "PARTIAL") lines.push(snapshotPublishMessages.partial);
  return lines;
}

export function snapshotPublishErrorMessage(code: string): string {
  switch (code) {
    case "NOT_FOUND":
      return "Snapshot đã hết hạn trên máy, hãy đọc lại.";
    case "SNAPSHOT_STALE":
      return "Snapshot không còn dùng được, hãy đọc lại.";
    case "VALIDATION_FAILED":
      return "Dữ liệu snapshot không hợp lệ.";
    default:
      return snapshotErrorMessage("UNKNOWN");
  }
}

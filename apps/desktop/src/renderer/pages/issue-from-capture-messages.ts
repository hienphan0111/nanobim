import { issueCreateMessages } from "./issue-create-messages";

export type IssueFromCaptureStep = 1 | 2 | 3 | 4;

export const issueFromCaptureMessages = {
  uploading: "Đang tải ảnh lên…",
  savingViewpoint: "Đang lưu viewpoint…",
  creatingIssue: "Đang tạo issue…",
  created: (title: string) => `Đã tạo issue ${title}.`,
} as const;

/** Text for a failed step; `code` is the bridge/server error code. */
export function issueFromCaptureErrorMessage(step: IssueFromCaptureStep, code: string): string {
  if (step === 1 && code === "NOT_FOUND") return "Ảnh chụp đã hết hạn. Chụp lại.";
  if (code === "VIEWPOINT_IMAGE_INVALID") return "Ảnh tải lên không khớp ảnh đã chụp. Chụp lại.";
  if (code === "VIEWPOINT_BINDING_INVALID" || code === "ISSUE_SOURCE_UNAVAILABLE") {
    return "Model này chưa gắn với dự án trên máy chủ.";
  }
  return issueCreateMessages.requestFailed;
}

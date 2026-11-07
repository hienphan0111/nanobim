import { describe, expect, it } from "vitest";
import { issueCreateMessages } from "./issue-create-messages";
import { issueFromCaptureErrorMessage, issueFromCaptureMessages } from "./issue-from-capture-messages";

describe("issueFromCaptureMessages", () => {
  it("uses the decided texts", () => {
    expect(issueFromCaptureMessages.uploading).toBe("Đang tải ảnh lên…");
    expect(issueFromCaptureMessages.savingViewpoint).toBe("Đang lưu viewpoint…");
    expect(issueFromCaptureMessages.creatingIssue).toBe("Đang tạo issue…");
    expect(issueFromCaptureMessages.created("A")).toBe("Đã tạo issue A.");
  });

  it("maps error codes", () => {
    expect(issueFromCaptureErrorMessage(1, "NOT_FOUND")).toBe("Ảnh chụp đã hết hạn. Chụp lại.");
    expect(issueFromCaptureErrorMessage(3, "VIEWPOINT_IMAGE_INVALID")).toBe("Ảnh tải lên không khớp ảnh đã chụp. Chụp lại.");
    const model = "Model này chưa gắn với dự án trên máy chủ.";
    expect(issueFromCaptureErrorMessage(3, "VIEWPOINT_BINDING_INVALID")).toBe(model);
    expect(issueFromCaptureErrorMessage(4, "ISSUE_SOURCE_UNAVAILABLE")).toBe(model);
    expect(issueFromCaptureErrorMessage(4, "WHATEVER")).toBe(issueCreateMessages.requestFailed);
    expect(issueFromCaptureErrorMessage(2, "NOT_FOUND")).toBe(issueCreateMessages.requestFailed);
  });
});

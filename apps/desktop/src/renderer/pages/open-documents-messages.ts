import { revitConnectionMessages } from "./revit-connection-messages.js";

export const openDocumentsMessages = {
  title: "Tài liệu đang mở trong Revit",
  // Section-level load errors reuse the f71 strings verbatim.
  deviceNotEnrolled: revitConnectionMessages.deviceNotEnrolled,
  agentUnavailable: revitConnectionMessages.agentUnavailable,
  invalid: revitConnectionMessages.invalid,
  loadFailed: "Không thể tải danh sách tài liệu đang mở. Vui lòng thử lại.",
  bindElsewhere: "Model này đã gắn với dự án khác.",
  bindForbidden: "Bạn không có quyền quản lý dự án.",
  bindDeviceSessionInvalid: "Thiết bị chưa đăng ký hoặc đã hết hạn.",
  bindFailed: "Không thể gắn model vào dự án. Vui lòng thử lại.",
} as const;

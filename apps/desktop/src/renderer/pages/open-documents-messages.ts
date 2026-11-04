import { revitConnectionMessages } from "./revit-connection-messages.js";

export const openDocumentsMessages = {
  title: "Đang mở trong Revit",
  empty: "Không có tài liệu nào đang mở trong Revit.",
  loading: "Đang tải danh sách tài liệu đang mở…",
  bound: "Đã gắn vào dự án này",
  unbound: "Chưa gắn",
  sessionOnly: "Lưu file trước khi gắn",
  bindAction: "Gắn vào dự án",
  binding: "Đang gắn…",
  active: "Đang hoạt động",
  revitYear: (year: number) => `Revit ${year}`,
  epoch: (epoch: number) => `epoch ${epoch}`,
  announceLoaded: (n: number) => `Đã tải ${n} tài liệu đang mở trong Revit.`,
  announceBound: (title: string) => `Đã gắn vào dự án: ${title}`,
  bindLabel: (title: string) => `Gắn vào dự án: ${title}`,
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

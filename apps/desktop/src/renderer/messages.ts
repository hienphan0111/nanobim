// Vietnamese is the default locale; bridge codes stay available as diagnostic data.
export const desktopMessages = {
  title: "Mach BIM",
  routes: "Điều hướng",
  appVersion: "Phiên bản ứng dụng",
  route: "Tuyến hiện tại",
  loading: "Đang tải…",
  bootstrapFailed: "Không thể khởi tạo ứng dụng.",
  rendererSession: "Phiên renderer",
  enabledMethods: "Các phương thức được bật",
} as const;

const bridgeErrors: Readonly<Record<string, string>> = {
  CAPABILITY_NOT_ENABLED: "Tính năng chưa được bật.",
  IPC_SESSION_MISMATCH: "Phiên renderer không khớp.",
  IPC_LIMIT_EXCEEDED: "Yêu cầu vượt quá giới hạn.",
  VALIDATION_FAILED: "Yêu cầu không hợp lệ.",
  DEADLINE_EXCEEDED: "Yêu cầu đã hết thời gian chờ.",
  INTERNAL: "Đã xảy ra lỗi nội bộ.",
};

export function bootstrapErrorMessage(code: string): string {
  return Object.hasOwn(bridgeErrors, code)
    ? bridgeErrors[code]!
    : desktopMessages.bootstrapFailed;
}

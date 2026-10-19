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
  authState: "Trạng thái xác thực",
  userId: "Mã người dùng",
  signIn: "Đăng nhập",
  signingIn: "Đang đăng nhập…",
  signOut: "Đăng xuất",
  signInFailed: "Đăng nhập không thành công hoặc đã hết thời gian.",
  pageUnavailable: "Trang này chưa khả dụng.",
  refineFilters: "Đã đạt giới hạn kết quả. Hãy tinh chỉnh bộ lọc để thu hẹp danh sách.",
  authFailed: "Thao tác xác thực không thành công.",
} as const;

const bridgeErrors: Readonly<Record<string, string>> = {
  CAPABILITY_NOT_ENABLED: "Tính năng chưa được bật.",
  IPC_SESSION_MISMATCH: "Phiên renderer không khớp.",
  IPC_LIMIT_EXCEEDED: "Yêu cầu vượt quá giới hạn.",
  VALIDATION_FAILED: "Yêu cầu không hợp lệ.",
  DEADLINE_EXCEEDED: "Yêu cầu đã hết thời gian chờ.",
  INTERNAL: "Đã xảy ra lỗi nội bộ.",
};

const authErrors: Readonly<Record<string, string>> = {
  ...bridgeErrors,
  STATE_MISMATCH: "Phản hồi đăng nhập không hợp lệ.",
  INVALID_CALLBACK: "Phản hồi đăng nhập không hợp lệ.",
  AUTH_DENIED: "Đăng nhập bị từ chối.",
  AUTH_TIMEOUT: "Đăng nhập đã hết thời gian chờ.",
  AUTH_CANCELLED: "Đăng nhập đã bị hủy.",
  TOKEN_ENDPOINT_ERROR: "Máy chủ xác thực không phản hồi đúng.",
  INVALID_TOKEN_RESPONSE: "Máy chủ xác thực trả về dữ liệu không hợp lệ.",
  ID_TOKEN_CLAIM_INVALID: "Thông tin định danh không hợp lệ.",
};

/** Catalog text by error code; unknown codes get the generic message plus the code. Server text is never used. */
export function authErrorMessage(code: string): string {
  return Object.hasOwn(authErrors, code)
    ? authErrors[code]!
    : `${desktopMessages.authFailed} (${code})`;
}

export function bootstrapErrorMessage(code: string): string {
  return Object.hasOwn(bridgeErrors, code)
    ? bridgeErrors[code]!
    : desktopMessages.bootstrapFailed;
}

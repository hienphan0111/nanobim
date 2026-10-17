// Vietnamese is the default locale for desktop authentication (UI-3).
export const authMessages = {
  signInTitle: "Đăng nhập",
  callbackComplete: "Bạn có thể đóng cửa sổ này và quay lại ứng dụng.",
  badRequest: "Yêu cầu không hợp lệ.",
  notFound: "Không tìm thấy.",
  methodNotAllowed: "Phương thức không được phép.",
  STATE_MISMATCH: "Trạng thái đăng nhập không khớp.",
  AUTH_DENIED: "Yêu cầu đăng nhập bị từ chối.",
  AUTH_TIMEOUT: "Đã hết thời gian chờ đăng nhập.",
  AUTH_CANCELLED: "Đã hủy đăng nhập.",
  TOKEN_ENDPOINT_ERROR: "Yêu cầu đổi mã đăng nhập thất bại.",
  INVALID_TOKEN_RESPONSE: "Phản hồi đổi mã đăng nhập không hợp lệ.",
  ID_TOKEN_CLAIM_INVALID: "Thông tin xác thực danh tính không hợp lệ.",
  INVALID_CALLBACK: "Phản hồi đăng nhập không hợp lệ.",
} as const;

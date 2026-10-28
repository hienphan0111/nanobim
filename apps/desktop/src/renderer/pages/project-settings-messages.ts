export const configKeyLabels: Readonly<Record<string, string>> = {
  "rounding.length.decimals": "Số lẻ chiều dài",
  "rounding.area.decimals": "Số lẻ diện tích",
  "rounding.volume.decimals": "Số lẻ thể tích",
  "rounding.mode": "Kiểu làm tròn",
};

export const configOriginLabels = {
  TENANT_DEFAULT: "mặc định tổ chức",
  PROJECT_OVERRIDE: "ghi đè dự án",
} as const;

export const projectSettingsMessages = {
  useDefault: "dùng mặc định",
  stale: "cấu hình đã có phiên bản mới",
  unchanged: "không có thay đổi",
  archived: "dự án đã lưu trữ",
  forbidden: "cần quyền quản lý dự án",
  retryable: "Không thể lưu cấu hình, vui lòng thử lại.",
  offline: "Đang ngoại tuyến, không thể lưu cấu hình.",
  loadFailed: "Không thể tải cấu hình dự án.",
  validationFailed: "Cấu hình không hợp lệ.",
  invalidInteger: "Nhập số nguyên từ 0 đến 6.",
  invalidMode: "Chọn HALF_UP hoặc HALF_EVEN.",
  invalidValue: "Giá trị không hợp lệ.",
  reasonInvalid: "Lý do phải có từ 1 đến 2000 ký tự.",
  failed: "Không thể lưu cấu hình.",
} as const;

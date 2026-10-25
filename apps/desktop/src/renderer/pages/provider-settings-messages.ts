import type { ProviderErrorCode, ProviderKind } from "@mach-bim/settings-core";

export const providerKindLabels: Readonly<Record<ProviderKind, string>> = {
  anthropic: "anthropic",
  openai: "openai",
  openai_compatible: "openai_compatible",
};

export const providerSettingsMessages = {
  title: "Provider AI",
  kind: "Loại provider",
  baseUrl: "Địa chỉ máy chủ (Base URL)",
  defaultModel: "Model mặc định",
  egressProjectDocuments: "Cho phép gửi tài liệu dự án tới provider",
  monthlyTokens: "Hạn mức token hằng tháng",
  monthlyCostUsd: "Hạn mức chi phí hằng tháng (USD)",
  save: "Lưu",
  revert: "Hoàn tác",
  saving: "Đang lưu…",
  loading: "Đang tải…",
  reload: "Tải lại",
  apiKey: "API key",
  keySaved: "Đã lưu API key",
  keyMissing: "Chưa có API key",
  forbidden: "Cần quyền quản trị tổ chức để thay đổi provider",
  reloaded: "Cài đặt đã thay đổi, đã tải lại",
  kindNeedsNewKey: "Đổi loại provider cần nhập API key mới",
  keyStoreUnavailable: "Máy chủ chưa cấu hình kho khóa",
  offline: "Đang ngoại tuyến, không thể lưu thay đổi.",
  loadFailed: "Không thể tải cài đặt provider.",
  saveFailed: "Không thể lưu cài đặt provider.",
  etagMissing: "Không xác định được phiên bản cài đặt, hãy tải lại.",
  testConnection: "Kiểm tra kết nối",
  testConnectionDisabled: "Kiểm tra provider mở ở giai đoạn P4",
} as const;

export type ProviderSettingsMessageKey = "forbidden" | "reloaded" | "kindNeedsNewKey" | "keyStoreUnavailable" | "offline";

export const providerFieldErrorMessages: Readonly<Record<ProviderErrorCode | "invalid", string>> = {
  required: "Bắt buộc nhập.",
  invalidEnum: "Giá trị không hợp lệ.",
  invalidUrl: "Địa chỉ phải là URL https hợp lệ, không chứa tài khoản, query hoặc fragment.",
  notAllowed: "Chỉ dùng cho provider tương thích OpenAI.",
  outOfRange: "Giá trị nằm ngoài phạm vi cho phép.",
  notBoolean: "Giá trị phải là đúng hoặc sai.",
  invalidCredentialRef: "Tham chiếu khóa không hợp lệ.",
  invalid: "Giá trị không hợp lệ.",
};

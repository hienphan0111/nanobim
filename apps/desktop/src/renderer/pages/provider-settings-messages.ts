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
  testing: "Đang kiểm tra…",
  testUnsaved: "Lưu thay đổi trước khi kiểm tra",
  checkedAt: "Kiểm tra lúc",
} as const;

export const providerTestStateMessages: Readonly<Record<string, string>> = {
  READY: "Kết nối sẵn sàng",
  FAILED: "Kết nối thất bại",
  CAPABILITY_NOT_ENABLED: "Chưa hỗ trợ kiểm tra loại này",
};

export const providerTestFallbackMessage = "Không thể kiểm tra kết nối, hãy thử lại sau.";

/** Fixed text per code; server message/details are never shown. */
export const providerTestErrorMessages: Readonly<Record<string, string>> = {
  PROVIDER_NOT_CONFIGURED: "Chưa cấu hình provider.",
  PROVIDER_CREDENTIAL_AMBIGUOUS: "Có nhiều API key khớp, không xác định được key cần dùng.",
  PROVIDER_AUTH_FAILED: "API key bị từ chối hoặc không hợp lệ.",
  PROVIDER_MODEL_NOT_FOUND: "Không tìm thấy model mặc định ở provider.",
  PROVIDER_RATE_LIMITED: "Provider đang giới hạn tốc độ, thử lại sau.",
  PROVIDER_REJECTED: "Provider từ chối yêu cầu kiểm tra.",
  PROVIDER_UNREACHABLE: "Không kết nối được tới provider, thử lại sau.",
  CONFIG_HASH_MISMATCH: "Cấu hình đã đổi, đã tải lại",
  FORBIDDEN: "Chỉ quản trị tổ chức được kiểm tra kết nối",
  offline: "Đang ngoại tuyến, không thể kiểm tra kết nối.",
};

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

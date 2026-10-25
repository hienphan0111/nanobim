export const appearanceSettingsMessages = {
  title: "Giao diện",
  density: "Mật độ hiển thị",
  theme: "Chủ đề",
  timezoneDisplay: "Múi giờ hiển thị",
  language: "Ngôn ngữ",
  save: "Lưu",
  revert: "Hoàn tác",
  saving: "Đang lưu…",
  loading: "Đang tải…",
  reload: "Tải lại",
  reloaded: "Cài đặt đã thay đổi, đã tải lại",
  forbidden: "Bạn không có quyền thay đổi cài đặt này.",
  notFound: "Không tìm thấy cài đặt giao diện.",
  offline: "Đang ngoại tuyến, không thể lưu thay đổi.",
  loadFailed: "Không thể tải cài đặt giao diện.",
  saveFailed: "Không thể lưu cài đặt giao diện.",
  etagMissing: "Không xác định được phiên bản cài đặt, hãy tải lại.",
  densityComfortable: "Thoải mái",
  densityCompact: "Gọn",
  themeSystem: "Theo hệ thống",
  themeLight: "Sáng",
  themeDark: "Tối",
  languageVi: "Tiếng Việt",
  languageEn: "English",
  languageEnUnavailable: "Chưa có bản tiếng Anh",
} as const;

export type AppearanceSettingsMessageKey = "reloaded" | "forbidden" | "notFound" | "offline";

export const appearanceFieldErrorMessages: Readonly<Record<string, string>> = {
  invalid: "Giá trị không hợp lệ.",
  invalidEnum: "Giá trị không hợp lệ.",
  invalidTimezone: "Múi giờ không hợp lệ.",
  outOfRange: "Giá trị nằm ngoài phạm vi cho phép.",
  emptyString: "Bắt buộc nhập.",
};

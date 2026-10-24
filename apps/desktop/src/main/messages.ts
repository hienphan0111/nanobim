// Vietnamese is the default locale for native desktop dialogs.
export const closeMessages = {
  unsavedDrafts: "Bạn có bản nháp chưa được lưu.",
  returnToSave: "Chọn Bỏ thay đổi để tiếp tục, hoặc chọn Lưu để quay lại cửa sổ và tự lưu bản nháp.",
  save: "Lưu",
  discard: "Bỏ thay đổi",
  cancel: "Hủy",
} as const;

export const exportMessages = {
  inProgress: "Đang xuất file, bạn sẽ nhận thông báo khi xong",
  saved: (fileName: string) => `Đã lưu ${fileName}`,
  failedPrefix: (fileName: string) => `Không thể lưu ${fileName}.`,
  checksumMismatch: "File tải về không vượt qua kiểm tra toàn vẹn.",
  network: "Lỗi mạng khi tải file.",
  grantExpired: "Liên kết tải đã hết hạn.",
  failed: "Đã xảy ra lỗi khi xuất file.",
} as const;

export const providerCredentialMessages = {
  failed: "Không thể lưu khóa API của provider.",
} as const;

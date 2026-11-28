export const projectDocumentsMessages = {
  eyebrow: "PROJECT WORKSPACE",
  lead: "Quản lý tiêu chuẩn và tài liệu BIM của dự án.",
  title: "Tài liệu thiết kế",
  selectProject: "Chọn dự án",
  selectProjectHint: "Hãy chọn một dự án để xem tài liệu.",
  search: "Tìm kiếm",
  searchAction: "Tìm",
  searchTooLong: "Từ khóa tìm kiếm tối đa 200 ký tự.",
  colCode: "Mã",
  colName: "Tên",
  colKind: "Loại",
  colPageCount: "Số trang",
  colRevision: "Phiên bản",
  colState: "Trạng thái",
  colActions: "Thao tác",
  open: "Mở",
  noValue: "—",
  empty: "Chưa có tài liệu nào.",
  loadFailed: "Không tải được danh sách tài liệu.",
  documentsChanged: "Tài liệu đã thay đổi — hãy tải lại.",
  reload: "Tải lại",
  loadMore: "Tải thêm",
  unknownState: "Không xác định",
  upload: {
    open: "Tải tài liệu lên",
    title: "Tải tài liệu lên",
    fieldCode: "Mã tài liệu",
    fieldName: "Tên tài liệu",
    fieldKind: "Loại tài liệu",
    submit: "Chọn tệp và tải lên",
    retry: "Thử lại",
    cancel: "Hủy",
    close: "Đóng",
    offline: "Đang ngoại tuyến: không thể tải tài liệu lên. Hãy thử lại khi có mạng.",
    created: "Đã thêm tài liệu.",
    steps: {
      picking: "Đang chọn tệp…",
      uploading: "Đang tải tệp lên…",
      finalizing: "Đang hoàn tất tải lên…",
      scanning: "Đang kiểm tra tệp…",
      ready: "Tệp đã sẵn sàng.",
      creating: "Đang tạo tài liệu…",
      cancelled: "Đã hủy tải lên.",
      "cancelled-remote": "đã huỷ xử lý tệp",
    } as Readonly<Record<string, string>>,
    cancelProcessing: "huỷ xử lý",
    cancelReason: "Lý do huỷ",
    defaultCancelReason: "người dùng huỷ",
    cancelReasonInvalid: "Lý do huỷ không hợp lệ (1–2000 ký tự).",
    cancelNotices: {
      CANCEL_TOO_LATE: "tệp đã xử lý xong, không huỷ được",
    } as Readonly<Record<string, string>>,
    cancelErrors: {
      CANCEL_FORBIDDEN: "cần quyền ghi trong dự án",
      CANCEL_RETRYABLE: "Chưa huỷ được do lỗi kết nối hoặc máy chủ. Hãy thử lại.",
      CANCEL_FAILED: "Không huỷ xử lý được tệp.",
    } as Readonly<Record<string, string>>,
    kinds: {
      DRAWING: "Bản vẽ",
      PDF: "PDF",
      STATIC_REPORT: "Báo cáo tĩnh",
      CALCULATION_REPORT: "Báo cáo tính toán",
    } as Readonly<Record<string, string>>,
    fieldErrors: {
      REQUIRED: "Trường này là bắt buộc.",
      DOCUMENT_CODE_CONFLICT: "Mã tài liệu đã tồn tại trong dự án.",
    } as Readonly<Record<string, string>>,
    invalidField: "Giá trị không hợp lệ.",
    errors: {
      UPLOAD_HANDLE_INVALID: "Tệp đã chọn không còn khả dụng. Hãy chọn lại tệp.",
      UPLOAD_FILE_CHANGED: "Tệp đã thay đổi trong lúc tải lên. Hãy chọn lại tệp.",
      UPLOAD_REJECTED: "Máy chủ từ chối tệp tải lên.",
      UPLOAD_TRANSPORT_FAILED: "Tải lên thất bại do lỗi kết nối. Hãy thử lại.",
      SCAN_TIMEOUT: "Việc kiểm tra tệp mất quá nhiều thời gian. Hãy thử lại sau.",
      SOURCE_REJECTED: "Tệp bị từ chối.",
      SOURCE_NOT_READY: "Tệp chưa sẵn sàng. Hãy thử lại sau ít phút.",
      NOT_SIGNED_IN: "Bạn cần đăng nhập để tải tài liệu lên.",
      JOB_NOT_FOUND: "không tìm thấy job",
      JOB_FAILED: "Xử lý tệp thất bại. Hãy tải tệp lên lại.",
      JOB_PARTIAL: "Xử lý tệp thất bại. Hãy tải tệp lên lại.",
    } as Readonly<Record<string, string>>,
    rejectedBy: {
      UPLOAD_TOO_LARGE: "Tệp vượt quá dung lượng cho phép.",
      VALIDATION_FAILED: "Tệp không hợp lệ hoặc rỗng.",
      STORAGE_REJECTED: "Kho lưu trữ từ chối tệp.",
    } as Readonly<Record<string, string>>,
    genericError: "Không tải được tài liệu lên. Hãy thử lại.",
  },
  states: {
    PROCESSING: "Đang xử lý",
    READY: "Sẵn sàng",
    REJECTED: "Bị từ chối",
  } as Readonly<Record<string, string>>,
} as const;

/** Vietnamese text for an upload/create error; raw codes are never shown. */
export function uploadErrorMessage(code: string, backendCode?: string): string {
  const u = projectDocumentsMessages.upload;
  if (code === "UPLOAD_REJECTED" && backendCode !== undefined && Object.hasOwn(u.rejectedBy, backendCode)) {
    return u.rejectedBy[backendCode]!;
  }
  return Object.hasOwn(u.errors, code) ? u.errors[code]! : u.genericError;
}

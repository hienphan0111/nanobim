import { revitConnectionMessages } from "./revit-connection-messages";

export type SnapshotErrorKind =
  | "CONTEXT_MISMATCH"
  | "SNAPSHOT_STALE"
  | "REVIT_BUSY"
  | "SCOPE_UNSUPPORTED"
  | "LOCAL_HANDSHAKE_REQUIRED"
  | "DEVICE_NOT_ENROLLED"
  | "NOT_FOUND"
  | "CURSOR_INVALID"
  | "AGENT_UNAVAILABLE"
  | "SIGNED_OUT"
  | "INVALID"
  | "UNKNOWN";

const stale = "Model đã thay đổi trong lúc đọc. Chạy lại snapshot.";

export const snapshotMessages = {
  eyebrow: "MODEL REVIEW",
  title: "Kiểm tra mô hình",
  lead: "Chọn mô hình, trao đổi với trợ lý và review các phát hiện theo dự án.",
  signedOut: "Đăng nhập để kiểm tra mô hình.",
  noProject: "Chọn một dự án trước.",
  projectCatalogLink: "Mở danh sách dự án",

  modelLabel: "Model",
  activeSuffix: "(đang mở)",
  noModels: "Chưa có model nào của dự án đang mở trong Revit.",
  modelsPageLink: "Mở trang Model",

  scopeLegend: "Phạm vi đọc",
  scopeSelection: "Phần tử đang chọn",
  scopeActiveView: "View đang mở",
  scopeUniqueIds: "Theo UniqueId",
  notActiveHint: "Model này cần là cửa sổ đang hoạt động trong Revit.",
  uniqueIdsLabel: "Danh sách UniqueId (mỗi dòng một giá trị)",
  fieldsLabel: "Danh sách field (mỗi dòng một field)",
  uniqueIdsTooFew: "Nhập ít nhất 1 UniqueId.",
  uniqueIdsTooMany: "Tối đa 10 000 UniqueId.",
  fieldsTooFew: "Nhập ít nhất 1 field.",
  fieldsTooMany: "Tối đa 100 field.",
  fieldInvalid: (line: number, text: string) => `Dòng ${line}: field không hợp lệ "${text}".`,
  run: "Chạy snapshot",
  running: "Đang đọc…",

  reading: (read: number, expected: number) => `Đang đọc ${read}/${expected} phần tử…`,
  starting: "Đang bắt đầu snapshot…",
  preparing: "Đang chuẩn bị…",

  localSnapshot: "Snapshot cục bộ, chưa được lưu lên server.",
  complete: (read: number) => `Đã đọc đủ ${read} phần tử.`,
  partial: (read: number, expected: number, failed: number) =>
    `Chỉ đọc được ${read}/${expected} phần tử (${failed} lỗi). Kết quả chưa đầy đủ.`,
  stale,
  failed: "Không đọc được snapshot. Kiểm tra model đang mở và các field.",

  tableCaption: "Kết quả snapshot",
  uniqueIdHeader: "UniqueId",
  nullValue: "—",
  missingParameter: "Không có tham số",
  prev: "Trang trước",
  next: "Trang sau",
  page: (n: number, total: number) => `Trang ${n}/${total}`,
  metadata: (
    epochStart: number | string,
    epochEnd: number | string,
    coverage: { expected: number; read: number; failed: number; unsupported: number },
  ) =>
    `Epoch ${epochStart} → ${epochEnd}. Mong đợi ${coverage.expected}, đã đọc ${coverage.read}, lỗi ${coverage.failed}, không hỗ trợ ${coverage.unsupported}.`,
} as const;

export function snapshotErrorMessage(kind: SnapshotErrorKind): string {
  switch (kind) {
    case "CONTEXT_MISMATCH":
      return "Model đã đóng hoặc không còn là cửa sổ đang hoạt động trong Revit.";
    case "SNAPSHOT_STALE":
      return snapshotMessages.stale;
    case "REVIT_BUSY":
      return "Revit đang đọc một snapshot khác. Thử lại sau ít giây.";
    case "SCOPE_UNSUPPORTED":
      return "Phạm vi này chưa được hỗ trợ.";
    case "LOCAL_HANDSHAKE_REQUIRED":
      return "Đang kết nối Revit, thử lại sau khi trạng thái là sẵn sàng.";
    case "DEVICE_NOT_ENROLLED":
      return revitConnectionMessages.deviceNotEnrolled;
    case "NOT_FOUND":
      return "Snapshot đã hết hạn. Chạy lại.";
    case "CURSOR_INVALID":
      return "Không đọc tiếp được snapshot. Chạy lại.";
    case "AGENT_UNAVAILABLE":
      return revitConnectionMessages.agentUnavailable;
    case "SIGNED_OUT":
      return revitConnectionMessages.signedOut;
    case "INVALID":
      return revitConnectionMessages.invalid;
    case "UNKNOWN":
      return revitConnectionMessages.unknown;
  }
}

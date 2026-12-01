import type { JobState } from "@mach-bim/job-core";
import { modelRulesMessages, type RunReason } from "./model-rules-messages";

type FindingReason = keyof typeof modelRulesMessages.rowReasons;

const jobStates: Record<JobState, string> = {
  QUEUED: "Đang chờ kiểm tra",
  RUNNING: "Đang kiểm tra",
  CANCEL_REQUESTED: "Đang hủy",
  SUCCEEDED: "Đã kiểm tra xong",
  PARTIAL: "Kết quả chưa đầy đủ",
  FAILED: "Kiểm tra thất bại",
  CANCELLED: "Đã hủy",
};

const errors: Record<string, string> = {
  CHECK_SNAPSHOT_STALE: "Snapshot đã cũ. Đọc lại model rồi kiểm tra lại.",
  VALIDATION_FAILED: "Yêu cầu kiểm tra không hợp lệ.",
  NOT_FOUND: "Không tìm thấy lần kiểm tra này.",
  CANCEL_FORBIDDEN: "Bạn không có quyền hủy",
  CANCEL_FAILED: "Không hủy được lần kiểm tra.",
  OFFLINE: "Không kết nối được máy chủ. Thử lại sau.",
};

const GENERIC_ERROR = "Không thực hiện được yêu cầu kiểm tra. Thử lại sau.";

export const checkRunMessages = {
  jobState: (state: JobState): string => jobStates[state],
  partialBanner: "Kết quả chưa đầy đủ — đây không phải lần quét hoàn chỉnh",
  failedBanner: "Lần kiểm tra thất bại — không có kết quả hoàn chỉnh.",
  cancelledBanner: "Lần kiểm tra đã bị hủy — không phải lần quét hoàn chỉnh.",
  defaultCancelReason: "Người dùng hủy kiểm tra",
} as const;

/** Vietnamese text for an error code; unknown codes get a generic message. */
export function checkRunErrorMessage(code: string): string {
  return Object.hasOwn(errors, code) ? errors[code]! : GENERIC_ERROR;
}

/** Banner for a terminal state that must not read as a complete scan; null for SUCCEEDED/in-flight. */
export function checkRunBanner(state: JobState): string | null {
  if (state === "PARTIAL") return checkRunMessages.partialBanner;
  if (state === "FAILED") return checkRunMessages.failedBanner;
  if (state === "CANCELLED") return checkRunMessages.cancelledBanner;
  return null;
}

/** Row reason text, reusing the model-rules catalog; empty for an absent or unknown reason. */
export function findingReasonText(reason: string | undefined): string {
  if (reason === undefined || !Object.hasOwn(modelRulesMessages.rowReasons, reason)) return "";
  return modelRulesMessages.rowReasons[reason as FindingReason];
}

export type { RunReason };

export const checkRunSectionMessages = {
  title: "Kiểm tra trên server",
  localLabel: "Kiểm tra cục bộ (trên máy này)",
  start: "Kiểm tra trên server",
  starting: "Đang bắt đầu…",
  cancel: "Hủy",
  noSnapshot: "Lưu snapshot lên server trước khi kiểm tra trên server.",
  rulesetSummary: (title: string, version: number) => `Bộ quy tắc: ${title} (phiên bản ${version})`,
  rulesetUnavailable: "Chưa tải được bộ quy tắc.",
  progress: (percent: number) => `Tiến độ: ${percent}%`,
  runLabel: "Lần kiểm tra",
  currentRun: "Lần kiểm tra hiện tại",
  runOption: (time: string, state: string, elements: string) => `${time} — ${state} — ${elements} phần tử`,
  coverage: (read: number, expected: number, unsupported: number, failed: number, notEvaluated: number) =>
    `Đã đọc ${read}/${expected} phần tử; không hỗ trợ ${unsupported}; lỗi đọc ${failed}; dòng chưa đánh giá ${notEvaluated}.`,
  zeroFailures: "0 lỗi",
  summaryCaption: "Tóm tắt theo quy tắc",
  summaryColumns: ["Quy tắc", "Đạt", "Lỗi", "Không áp dụng", "Chưa đánh giá"],
  findingsCaption: "Kết quả chi tiết",
  findingColumns: ["Quy tắc", "UniqueId", "Giá trị thực tế", "Mong đợi", "Lý do", "Id liên quan", "Issue"],
  issueLinkLabel: (id: string) => `Mở issue ${id}`,
  statusFilter: "Lọc trạng thái",
  filterAll: "Tất cả",
  filterFail: "Lỗi",
  filterNotEvaluated: "Chưa đánh giá",
  loadMore: "Tải thêm",
  loading: "Đang tải…",
  noFindings: "Không có kết quả nào.",
  absent: "—",
} as const;

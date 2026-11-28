import type { Expected, FindingSeverity, FindingStatus, RowReason, RunStatus } from "@mach-bim/check-core";

export type RunReason = RunStatus["reasons"][number];

const statusHeaders: Record<FindingStatus, string> = {
  PASS: "Đạt",
  FAIL: "Lỗi",
  NOT_APPLICABLE: "Không áp dụng",
  NOT_EVALUATED: "Chưa đánh giá",
};

const severityText: Record<FindingSeverity, string> = {
  LOW: "Thấp",
  MEDIUM: "Trung bình",
  HIGH: "Cao",
  CRITICAL: "Nghiêm trọng",
};

const rowReasons: Record<RowReason, string> = {
  RULE_INVALID: "Quy tắc không hợp lệ.",
  FIELD_NOT_IN_SNAPSHOT: "Field chưa được đọc trong snapshot.",
  TIMEOUT: "Hết thời gian kiểm tra.",
  CONDITION_FALSE: "Không thỏa điều kiện áp dụng.",
  PARAMETER_ABSENT: "Phần tử không có tham số này.",
  EMPTY_VALUE: "Giá trị trống.",
  UNSUPPORTED_VALUE_TYPE: "Kiểu giá trị chưa được hỗ trợ.",
  VALUE_TOO_LONG: "Giá trị quá dài để kiểm tra.",
  PARTIAL_SCOPE: "Snapshot chưa đầy đủ nên chưa kết luận được.",
};

const runReasons: Record<RunReason, string> = {
  SNAPSHOT_PARTIAL: "snapshot chưa đọc đủ phần tử",
  TIMEOUT: "hết thời gian kiểm tra",
};

export const modelRulesMessages = {
  sectionTitle: "Kiểm tra theo quy tắc",
  run: "Kiểm tra",
  rulesetSummary: (title: string, version: number, count: number) => `${title} v${version} · ${count} quy tắc`,
  ruleList: "Danh sách quy tắc",
  metricCaption: (total: number) => `trên ${total} lượt kiểm tra`,
  summaryCaption: "Kết quả theo quy tắc",
  ruleHeader: "Quy tắc",
  severityHeader: "Mức độ",
  ruleFilter: "Lọc theo quy tắc",
  failuresCaption: "Các phần tử lỗi",
  actualHeader: "Giá trị hiện tại",
  expectedHeader: "Yêu cầu",
  relatedIdsHeader: "UniqueId liên quan",
  checkAnnouncement: (sequence: number) => `Đã kiểm tra xong lần ${sequence}.`,
  localBanner: (hhmm: string) => `Kết quả kiểm tra cục bộ trên snapshot lúc ${hhmm}, chưa được lưu.`,
  partialBanner: (reasons: readonly RunReason[]) =>
    `Kết quả chưa đầy đủ: ${reasons.map((r) => runReasons[r]).join("; ")}.`,
  noneEvaluated: "Chưa đánh giá được quy tắc nào. Kiểm tra các field đã đọc.",
  noFailures: (n: number) => `Không phát hiện lỗi trong ${n} lượt kiểm tra.`,
  statusHeaders,
  severityText,
  rowReasons,
  runReasons,
  nullValue: "—",
  missingParameter: "Không có tham số",
  filterAll: "Tất cả",
  doneAnnouncement: "Đã kiểm tra xong.",
  expectedText: (expected: Expected): string => {
    switch (expected.kind) {
      case "REQUIRED":
        return "Giá trị không được để trống.";
      case "ENUM":
        return `Giá trị phải là một trong: ${expected.allowed.join(", ")}.`;
      case "PATTERN":
        return `Giá trị phải theo dạng "${expected.pattern}".`;
      case "UNIQUE":
        return "Giá trị không được trùng với phần tử khác.";
    }
  },
} as const;

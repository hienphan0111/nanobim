import { issueCreateMessages } from "./issue-create-messages";

export const issueFromFindingMessages = {
  open: "Tạo issue từ phát hiện",
  button: "Tạo issue",
  buttonLabel: (rule: string) => `Tạo issue từ phát hiện ${rule}`,
  panelTitle: "Tạo issue từ phát hiện",
  duplicateNotice: "Phát hiện này đã có issue đang mở",
  openExisting: "Mở issue đã có",
  openCreated: "Mở issue",
  reasonCounter: (n: number, max: number) => `${n}/${max}`,
  resendSecond: "Vẫn tạo issue thứ hai",
  close: "Đóng",
  submitting: "Đang tạo issue…",
  created: (title: string) => `Đã tạo issue ${title}.`,
  duplicateTitle: "Phát hiện này đã có issue.",
  duplicateHint: "Nhập lý do nếu vẫn muốn tạo thêm một issue.",
  fieldReason: "Lý do tạo thêm issue",
  resend: "Tạo thêm issue",
  reasonInvalid: "Lý do phải từ 1 đến 500 ký tự.",
  noValue: "không có giá trị",
  forbidden: "Bạn không có quyền tạo issue",
  findingGone: "Phát hiện này không còn tạo được issue",
  requestFailed: issueCreateMessages.requestFailed,
} as const;

/** Text for a failed create; `errorKind` is the controller's failed.errorKind. */
export function issueFromFindingErrorMessage(errorKind: string): string {
  if (errorKind === "FORBIDDEN") return issueFromFindingMessages.forbidden;
  if (errorKind === "FINDING_NOT_LINKABLE") return issueFromFindingMessages.findingGone;
  return issueFromFindingMessages.requestFailed;
}

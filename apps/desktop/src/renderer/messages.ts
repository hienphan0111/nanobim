// Vietnamese is the default locale; bridge codes stay available as diagnostic data.
export const desktopMessages = {
  routes: "Điều hướng",
  appVersion: "Phiên bản ứng dụng",
  loading: "Đang tải…",
  bootstrapFailed: "Không thể khởi tạo ứng dụng.",
  signIn: "Đăng nhập",
  signingIn: "Đang đăng nhập…",
  signOut: "Đăng xuất",
  offlineBanner: "Mất kết nối mạng. Các thao tác với máy chủ bị chặn cho đến khi có mạng trở lại.",
  signInFailed: "Đăng nhập không thành công hoặc đã hết thời gian.",
  pageUnavailable: "Trang này chưa khả dụng.",
  shell: {
    brand: "mạch.",
    tagline: "MEP & BIM WORKSPACE",
    statusName: "MẠCH BIM",
    skipToContent: "Chuyển tới nội dung",
    noProject: "Chưa chọn dự án",
    signedIn: "Đã đăng nhập",
    authStates: {
      SIGNED_OUT: "Đăng nhập để mở không gian làm việc của bạn.",
      EXPIRED: "Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.",
      AUTHENTICATING: "Đang chờ xác thực trong trình duyệt…",
    } as Readonly<Record<string, string>>,
  },
  refineFilters: "Đã đạt giới hạn kết quả. Hãy tinh chỉnh bộ lọc để thu hẹp danh sách.",
  issueList: {
    eventsChanged: "Danh sách issue đã thay đổi.",
    title: "Quản lý Issues",
    eyebrow: "REVIEW & PHỐI HỢP",
    lead: "Từ phát hiện đến xác nhận xử lý. Mỗi issue đều có người chịu trách nhiệm.",
    selectProject: "Chọn dự án",
    selectProjectHint: "Hãy chọn một dự án để xem issue.",
    views: "Chế độ xem",
    viewAll: "Tất cả",
    viewMine: "Việc của tôi",
    viewCreated: "Tôi tạo",
    viewAwaitingReview: "Chờ tôi review",
    notSupported: "Chưa hỗ trợ",
    filterStatus: "Trạng thái",
    filterSeverity: "Mức độ",
    filterAssignee: "Người phụ trách",
    filterSource: "Nguồn",
    clearFilters: "Xóa bộ lọc",
    overdueMark: "Quá hạn",
    anyOption: "Tất cả",
    overdue: "Quá hạn",
    search: "Tìm kiếm",
    searchAction: "Tìm",
    searchPlaceholder: "Tìm theo tiêu đề hoặc từ khóa…",
    emptyTitle: "Không có issue phù hợp",
    colTitle: "Tiêu đề",
    colStatus: "Trạng thái",
    colAssignee: "Người phụ trách",
    colSource: "Nguồn",
    colCode: "Mã",
    unknownPerson: "Người dùng đã rời dự án",
    sources: { MODEL: "Mô hình", DOCUMENT: "Hồ sơ", GENERAL: "Chung" } as Readonly<Record<string, string>>,
    colCreatedAt: "Ngày tạo",
    colSeverity: "Mức độ",
    colDueDate: "Hạn xử lý",
    noValue: "—",
    metricOpen: "Đang mở",
    metricMine: "Việc của tôi",
    metricAwaiting: "Chờ tôi review",
    metricOverdue: "Quá hạn",
    metricCaption: "Theo múi giờ dự án",
    countsFailed: "Không tải được số liệu issue.",
    exportCsv: "Xuất CSV",
    exportSaved: "Đã lưu file CSV.",
    exportTooLarge: "Danh sách quá lớn để xuất (tối đa 5 000 dòng). Hãy lọc bớt.",
    exportFailed: "Không xuất được file CSV.",
    loadMore: "Tải thêm",
    reload: "Tải lại",
    displayMode: "Kiểu hiển thị",
    modeList: "Danh sách",
    modeBoard: "Bảng",
    boardColumnEmpty: "Không có issue.",
    boardThumbnailAlt: "Ảnh minh họa của issue",
    empty: "Không có issue nào.",
    loadFailed: "Không tải được danh sách issue.",
    searchTooLong: "Từ khóa tìm kiếm quá dài (tối đa 200 ký tự).",
    viewConflict: "Bộ lọc xung đột với chế độ xem đang chọn.",
    unknownStatus: "Không xác định",
    statuses: {
      OPEN: "Mở",
      TRIAGED: "Đã phân loại",
      IN_PROGRESS: "Đang xử lý",
      RESOLVED_PENDING_CHECK: "Đã xử lý, chờ kiểm tra",
      CLOSED: "Đã đóng",
      REOPENED: "Mở lại",
    } as Readonly<Record<string, string>>,
    severities: {
      LOW: "Thấp",
      MEDIUM: "Trung bình",
      HIGH: "Cao",
      CRITICAL: "Nghiêm trọng",
    } as Readonly<Record<string, string>>,
  },
  authFailed: "Thao tác xác thực không thành công.",
  projectCatalog: {
    title: "Quản lý dự án",
    eyebrow: "PROJECT WORKSPACE",
    lead: "Tổ chức đội ngũ, theo dõi tiến độ và mở đúng không gian làm việc.",
    search: "Tìm theo tên hoặc mã",
    status: "Trạng thái",
    phase: "Giai đoạn",
    memberOnly: "Chỉ dự án của tôi",
    code: "Mã",
    name: "Tên",
    mode: "Chế độ",
    archived: "Lưu trữ",
    archivedLabel: "Đã lưu trữ",
    activeLabel: "Đang hoạt động",
    modeDesign: "Thiết kế",
    modeModelFromDesign: "Dựng mô hình từ thiết kế",
    loadMore: "Tải thêm",
    reload: "Tải lại",
    select: "Chọn",
    selected: "Đã chọn",
    empty: "Không có dự án nào.",
    queryTooLong: "Từ khóa tìm kiếm quá dài (tối đa 200 ký tự).",
    denied: "Bạn không có quyền truy cập dự án này.",
    failed: "Không thể tải danh mục dự án.",
    actions: "Thao tác",
    details: "Chi tiết",
  },
} as const;

const projectErrors: Readonly<Record<string, string>> = {
  FORBIDDEN: desktopMessages.projectCatalog.denied,
  ACCESS_DENIED: desktopMessages.projectCatalog.denied,
  "403": desktopMessages.projectCatalog.denied,
  UNAUTHENTICATED: "Phiên đăng nhập đã hết hạn.",
  VALIDATION_FAILED: "Yêu cầu không hợp lệ.",
  DEADLINE_EXCEEDED: "Yêu cầu đã hết thời gian chờ.",
  INTERNAL: "Đã xảy ra lỗi nội bộ.",
};

/** Catalog text by error code; unknown codes get the generic message. Server text is never used. */
export function projectErrorMessage(code: string): string {
  return Object.hasOwn(projectErrors, code) ? projectErrors[code]! : desktopMessages.projectCatalog.failed;
}

const bridgeErrors: Readonly<Record<string, string>> = {
  CAPABILITY_NOT_ENABLED: "Tính năng chưa được bật.",
  IPC_SESSION_MISMATCH: "Phiên renderer không khớp.",
  IPC_LIMIT_EXCEEDED: "Yêu cầu vượt quá giới hạn.",
  VALIDATION_FAILED: "Yêu cầu không hợp lệ.",
  DEADLINE_EXCEEDED: "Yêu cầu đã hết thời gian chờ.",
  INTERNAL: "Đã xảy ra lỗi nội bộ.",
};

const authErrors: Readonly<Record<string, string>> = {
  ...bridgeErrors,
  STATE_MISMATCH: "Phản hồi đăng nhập không hợp lệ.",
  INVALID_CALLBACK: "Phản hồi đăng nhập không hợp lệ.",
  AUTH_DENIED: "Đăng nhập bị từ chối.",
  AUTH_TIMEOUT: "Đăng nhập đã hết thời gian chờ.",
  AUTH_CANCELLED: "Đăng nhập đã bị hủy.",
  TOKEN_ENDPOINT_ERROR: "Máy chủ xác thực không phản hồi đúng.",
  INVALID_TOKEN_RESPONSE: "Máy chủ xác thực trả về dữ liệu không hợp lệ.",
  ID_TOKEN_CLAIM_INVALID: "Thông tin định danh không hợp lệ.",
};

/** Catalog text by error code; unknown codes get the generic message plus the code. Server text is never used. */
export function authErrorMessage(code: string): string {
  return Object.hasOwn(authErrors, code)
    ? authErrors[code]!
    : `${desktopMessages.authFailed} (${code})`;
}

export function bootstrapErrorMessage(code: string): string {
  return Object.hasOwn(bridgeErrors, code)
    ? bridgeErrors[code]!
    : desktopMessages.bootstrapFailed;
}

export const inboxMessages = {
  toggle: "Thông báo",
  unread: "chưa đọc",
  read: "Đã đọc",
  unreadLabel: "Chưa đọc",
  loadMore: "Tải thêm",
  markRead: "Đánh dấu đã đọc",
  reload: "Tải lại",
  loading: "Đang tải…",
  empty: "Không có thông báo.",
  needsReload: "Danh sách thông báo đã thay đổi hoặc không hợp lệ. Hãy tải lại.",
  failed: "Không thể xử lý thông báo.",
  type: "Loại",
  project: "Dự án",
  createdAt: "Thời gian",
  open: "Mở issue",
  denied: "Bạn không còn quyền xem issue này.",
  unknownType: "Bạn có một thông báo mới.",
  inProject: (name: string) => `Dự án: ${name}`,
  /** Sentence per notification type; `{c}` is the issue code and title, absent on old rows. */
  sentence: {
    "issue.assigned": { full: (t: string) => `${t} được giao cho bạn`, bare: "Một issue được giao cho bạn" },
    "issue.submitted": { full: (t: string) => `${t} đã được gửi chờ duyệt`, bare: "Một issue đã được gửi chờ duyệt" },
    "issue.closed": { full: (t: string) => `${t} đã được đóng`, bare: "Một issue đã được đóng" },
    "issue.reopened": { full: (t: string) => `${t} đã được mở lại`, bare: "Một issue đã được mở lại" },
    "issue.commented": { full: (t: string) => `${t} có bình luận mới`, bare: "Một issue có bình luận mới" },
    "issue.unassigned": { full: (t: string) => `${t} đã được giao cho người khác`, bare: "Một issue của bạn đã được giao cho người khác" },
  },
} as const;

/** One readable sentence for a notification; an unknown type never shows its raw code. */
export function notificationSentence(n: { type: string; issueCode?: string; issueTitle?: string }): string {
  if (!Object.hasOwn(inboxMessages.sentence, n.type)) return inboxMessages.unknownType;
  const entry = inboxMessages.sentence[n.type as keyof typeof inboxMessages.sentence];
  return n.issueCode !== undefined && n.issueTitle !== undefined
    ? entry.full(`${n.issueCode} “${n.issueTitle}”`)
    : entry.bare;
}

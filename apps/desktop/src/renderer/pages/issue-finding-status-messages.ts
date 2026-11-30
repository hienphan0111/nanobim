export const issueFindingStatusMessages = {
  title: "Kết quả kiểm tra mới nhất",
  reload: "Tải lại",
  loading: "Đang tải kết quả kiểm tra…",
  loadFailed: "Không tải được kết quả kiểm tra.",
  noLatest: "Chưa có lần kiểm tra mới sau khi tạo issue",
  stillFailing: "Vẫn lỗi",
  notFound: "Không còn thấy trong lần kiểm tra đầy đủ",
  notFoundNote: "Trạng thái issue không thay đổi; người rà soát cần tự xác minh trước khi xử lý.",
  notEvaluated: "Chưa đánh giá",
  notEvaluatedNote:
    "Lần kiểm tra này chưa đánh giá phát hiện này: lần chạy chưa đầy đủ (một phần), hoặc phạm vi hay phiên bản quy tắc khác với lần kiểm tra gốc. Không thể kết luận lỗi đã biến mất.",
  run: "Lần kiểm tra",
  completedAt: "Hoàn tất lúc",
  actual: "Thực tế",
  expected: "Mong đợi",
  noValue: "—",
} as const;

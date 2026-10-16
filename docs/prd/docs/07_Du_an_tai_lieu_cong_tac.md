> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 07 — Dự án, tài liệu và cộng tác

## Quản lý dự án và Không gian dự án

“Quản lý dự án” là danh mục toàn bộ dự án user có quyền; “Dự án” trong workspace là tài nguyên của một project đang chọn. Không tạo hai project stores. Danh mục có card/table, search tên/mã/chủ nhiệm, lọc giai đoạn/trạng thái, ghim cá nhân, tạo/sửa/nhân bản/archive/restore. Deep link dùng projectId; URL không có quyền trả state denied không fallback project khác.

Tạo yêu cầu mã duy nhất trong tenant, tên, owner active, mode DESIGN hoặc MODEL_FROM_DESIGN, timezone. Ngày kết thúc không trước bắt đầu. Các trường địa điểm, chủ đầu tư, diện tích, tầng, bộ môn là optional typed, không tự điền số 0. Đổi mode/config tạo version và báo tác động. Nhân bản chọn metadata/config/template; không clone issue, chat, model binding, user secrets hoặc approval cũ. Archive chặn job/mutation mới nhưng cho đọc evidence theo quyền. Không hard-delete project đã có lịch sử ở baseline.

Trang Dự án có tabs **Mô hình**, **Tài liệu**, **Thành viên & thông tin** (bố trí cuối cùng có thể giữ dialog hiện tại nếu không mất capability). Model row hiện tên, bộ môn, bản Revit, binding, session đang mở, lastChecked, snapshot time và actions kiểm tra/mở workspace/xem lỗi. Mở trang chỉ đọc kết nối; không ngầm sync nội dung RVT hoặc ghi metadata.

## Ba nhóm tài liệu

| Nhóm | Mục đích | Approval khác nhau |
|---|---|---|
| References tiêu chuẩn/BIM/hướng dẫn | Căn cứ áp dụng cho dự án | APPROVED_ACTIVE theo project; cần người chịu trách nhiệm kỹ thuật |
| Design documents | Bản vẽ, thuyết minh, report để review | Revision/readiness và trạng thái phát hành, giữ issue trên bản cũ |
| Knowledge sources | Nguồn extract/search/procedure/method | Rights + ingestion + curator review + publication; độc lập active project |

Một SourceRevision có thể được tham chiếu từ nhiều nhóm nếu ACL cho phép; không copy byte vô ích hoặc đồng nhất lifecycle. Project basis liệt kê exact approved source revisions và ngoại lệ. Đổi revision tiêu chuẩn không tự đổi basis đã dùng của run cũ.

## Form và rules tài liệu

Các trường: mã/tên, category `standard|bim|guide|other`, bộ môn, revision label, owner, ngày hiệu lực, file hoặc external URL, notes, rights. File upload tiến trình + checksum; hủy trước finalize xóa upload temp theo TTL. URL chỉ nhận https/http theo policy; hiển thị “liên kết ngoài — chưa lưu nội dung”, không gán hash của URL như hash tài liệu. Source name không dùng làm object path.

Lifecycle references: DRAFT → IN_REVIEW → APPROVED_ACTIVE → SUPERSEDED; DRAFT/IN_REVIEW/APPROVED_ACTIVE có thể ARCHIVED với lý do; restore về DRAFT nếu approval hoặc applicability đã hết hiệu lực, không tự trở lại active. Replacement revision tạo bản mới; bản cũ retained. Approval phải kiểm owner/role/source READY và quyết định kỹ thuật, không đủ chỉ upload xong.

List filters category/discipline/status/search kết hợp, sort ổn định, clear all; row selected không mất chỉ vì health refresh. Detail có preview, metadata, source hash, revisions, usages, audit, archive/restore. Sources bị revoke chặn bytes ở viewer/retrieval nhưng metadata issue vẫn tồn tại với badge.

## Đồng bộ đa người dùng

Mutation issue/project dùng DB transaction + outbox. Một user offline lưu draft local có nhãn CHƯA GỬI; queue publish chỉ sau reauth/membership và kiểm conflict. Không tự offline close/approve/execute model. Hai devices đăng nhập cùng user phải cùng identity nhưng session/document riêng. Notifications mặc định trong app; email/Teams là tích hợp tương lai chưa thuộc baseline. Deep link notification kiểm quyền hiện tại trước mở.

Membership removal phải kiểm issue mở, approvals và owned resources. Yêu cầu bàn giao hoặc manager quyết định explicit với audit; không xóa assignee lịch sử. Đổi assignee issue đang xử lý tạo TRIAGED, giữ resolution cũ, reason required và notification người cũ/mới.

## Kênh cộng tác desktop
P2 nghiệm thu bằng hai bản Electron trên hai tài khoản/máy và một shared FastAPI backend. Refresh credentials/ACL và delivery outbox là thật; không dùng đổi role demo. Registry document/issue lưu chung, local agent cache không quyết định ai có quyền đọc. Không cần Next.js để nghiệm thu P2.

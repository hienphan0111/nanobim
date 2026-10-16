> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 08 — Quản lý issues và vị trí review

![Trạng thái issue](../diagrams/05-issue-state.svg)

## Dữ liệu và giao diện

Issue list/board dùng cùng query. Saved views: Tất cả, Việc của tôi, Tôi tạo, Chờ tôi review; filters status/severity/assignee/source/overdue, search title/code. Card hiện mã, title, source revision/page hoặc view, assignee, due date, status và thumbnail. Detail gồm mô tả, ảnh gốc có vị trí, nguồn, timeline/comment, evidence sửa, actions theo role/state. Mọi status có nhãn và icon, không dựa màu.

Create tối thiểu title 1–200 ký tự, description ≤10.000, severity LOW/MEDIUM/HIGH/CRITICAL, sourceKind, project, assignee active có member.write, dueDate optional. Model/document review bắt buộc screenshot/page crop READY; general issue có thể không ảnh. SourceRef type MODEL/DOCUMENT/GENERAL là discriminated union; MODEL cần snapshot/binding, DOCUMENT cần revision/page. Title/HTML input được escape, không render raw user HTML.

## Transition table

| From | Action → To | Actor / guard |
|---|---|---|
| Create | → OPEN | issue.manage; source/evidence hợp lệ; assignment có thể chốt trong create |
| OPEN | TRIAGE → TRIAGED | issue.manage; assignee và severity đã xác nhận |
| TRIAGED, REOPENED | START → IN_PROGRESS | Assignee active có member.write; không archived project |
| IN_PROGRESS | SUBMIT → RESOLVED_PENDING_CHECK | Assignee có member.write; note không rỗng và ≥1 evidence/reference bản sửa |
| RESOLVED_PENDING_CHECK | VERIFY_CLOSE → CLOSED | issue.verify, khác assignee; note và review evidence |
| RESOLVED_PENDING_CHECK, CLOSED | REOPEN → REOPENED | issue.verify, khác assignee, reason required |
| OPEN, TRIAGED, IN_PROGRESS, REOPENED, RESOLVED_PENDING_CHECK | REASSIGN → TRIAGED | issue.manage; người mới khác người cũ và active; reason required |
| CLOSED | REASSIGN | Bị chặn; reopen trước để không âm thầm sửa công việc đã đóng |

Tên capability theo bảng canonical chương02. Create+triage là hai domain events nếu UI dùng “Tạo và giao”; không thêm trạng thái AUTO_CLOSED. “Đã sửa” chỉ là pending check, không kết luận validated. Chỉnh severity/due date/title giữ status nhưng increment revision và audit. Delete issue không nằm baseline; có cơ chế archive/void tương lai cần giữ audit và policy riêng.

## Location và lịch sử

Ảnh capture được linked với Viewpoint immutable. Thumbnail chỉ là rendition của image source hash; không sửa ảnh gốc. Annotated overlay lưu riêng có author/revision. User thay bằng ảnh upload tay phải bỏ target linked cũ hoặc giữ target cũ trong reference lịch sử khác, không ghép ảnh mới với vị trí cũ. Click ảnh có hai action rõ: “Xem ảnh/nguồn” và “Mở vị trí trong Revit” khi target đủ điều kiện.

Issue gắn revision ban đầu; sau sửa attach repairRevision và screenshot mới, không rewrite original. Khi mở hồ sơ đã superseded, banner cho biết đang xem bản cũ và link bản mới. Rebind source qua revision khác cần explicit mapping/review event. Finding có fingerprint để ngăn tạo trùng vô ý, nhưng người có quyền có thể tạo issue thứ hai có lý do; không dùng fingerprint tự merge mọi công việc.

## Acceptance journey tối thiểu

User A reviewer chọn đúng model và capture → tạo/giao cho B → B nhận inbox bằng user thật → B click location tới đúng Revit view trên máy B → B sửa bằng thao tác Revit và attach evidence → B submit → A xem source/repair diff và close. Chạy lại với context sai, deleted element, không có MCP, ảnh upload-only, ETag race, revoke user và mất ACK. Mỗi lỗi phải giữ issue/evidence và nêu bước xử lý; không tự chuyển file hoặc status.

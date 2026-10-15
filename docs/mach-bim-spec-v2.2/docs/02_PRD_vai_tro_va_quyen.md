> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 02 — PRD, vai trò, quyền và trải nghiệm chung

## Mục tiêu và journeys

1. Quản lý tạo dự án, thêm thành viên, đăng ký model và chuẩn hóa bộ tài liệu áp dụng. Nhóm thấy đúng nguồn/phiên bản trước review.
2. Reviewer chạy kiểm tra hoặc đọc hồ sơ, tạo issue có ảnh/vị trí và giao người xử lý. Người xử lý nhận ở “Việc của tôi”, mở đúng nguồn và gửi bằng chứng sửa.
3. Reviewer khác người xử lý xác nhận đóng hoặc yêu cầu sửa lại. Lịch sử không mất khi thay revision mô hình/hồ sơ.
4. Kỹ sư tính toán bằng method có căn cứ, trao đổi với AI để giải thích/đề xuất; chỉ áp dụng thay đổi input hoặc model qua hành động rõ ràng.
5. Chuyên gia biến tài liệu thành procedure/rule/method/skill có kiểm chứng, để cả nút bấm và chatbot tái sử dụng cùng nghiệp vụ.

## Vai trò

Quyền là capability theo phạm vi, không hard-code chỉ ba nhãn tài khoản mẫu. Một user có thể có nhiều role; quyền thiết kế và quyền quản trị tài khoản độc lập.

| Hành động | Org admin | Project manager / Reviewer | Engineer / assignee | Viewer | KB curator / publisher |
|---|---|---|---|---|---|
| Cấu hình identity/policy/secrets | Theo quyền org | Không mặc định | Cấu hình cá nhân trong policy | Preferences | Không mặc định |
| CRUD project/members/archive | Có quyền quản trị tương ứng | Nếu project.manage | Không | Không | Không |
| Xem project/data | Chỉ khi có membership/policy đọc | Có | Có | Có | Chỉ phạm vi được cấp |
| Upload tài liệu / sửa draft | Nếu member.write | Có | Có | Không | Trong scope được cấp |
| Duyệt tài liệu áp dụng / basis | Không tự có từ admin | Cần technical.approve | Không mặc định | Không | Chỉ nếu technical.approve |
| Tạo/giao issue | Cần issue.manage | Có | Mặc định chỉ đề xuất; mở quyền riêng nếu quyết định | Không | Không mặc định |
| Bắt đầu/gửi kiểm tra | Khi là assignee có write | Khi là assignee | Khi là assignee | Không | Khi là assignee |
| Đóng / reopen issue | Cần issue.verify và khác assignee | Có nếu khác assignee | Không | Không | Không mặc định |
| Focus Revit | Cần model.read trên máy được pair | Có | Có | Có khi có máy/session hợp lệ | Theo scope |
| Approve ChangeSet | Cần model.approve riêng | Theo policy kỹ thuật | Không tự có vì là người lập | Không | Không |
| Apply ChangeSet | Cần model.execute và approval hợp lệ | Theo capability | Theo capability | Không | Không |
| Skill publish | Không tự có từ admin | Cần skill.publish | Chỉ author khi được cấp | Không | Có nếu đủ role/test |

Backend kiểm tra role, membership hiệu lực, project active, resource tenant, capability lane và policy version ở thời điểm hành động. UI hide/disable chỉ là trợ giúp. Tenant lấy từ identity/session, không tin `tenantId` tự nhập.

## Capability canonical

Bảng dưới là registry duy nhất của tên capability. Mọi chương, catalog operation, bridge và code chỉ dùng các tên này; thêm hoặc đổi tên cần ADR và cập nhật bảng. Capability gắn theo scope `org`, `project` hoặc `device`; principal summary gửi renderer qua `desktop.bootstrap` là projection, backend và agent kiểm lại tại mỗi request.

| Capability | Scope | Cho phép | Guard bắt buộc |
|---|---|---|---|
| `org.admin` | org | Cấu hình identity/policy/secrets, quotas, entitlement, revoke device của người khác | Không tự có quyền kỹ thuật hoặc đọc dữ liệu project |
| `project.manage` | project | Tạo/sửa/archive project, thêm/gỡ thành viên, publish project config, xác nhận reconcile local→shared | Gỡ thành viên còn issue mở hoặc approval pending phải reassign trước |
| `project.read` | project | Xem project, tài liệu, issue, kết quả, audit trong scope | Mặc định của mọi membership active |
| `member.write` | project | Upload tài liệu, sửa draft, comment, worksheet, START/SUBMIT issue khi là assignee, PreviewChange | Không gồm tạo/giao issue hoặc duyệt |
| `issue.manage` | project | Create, TRIAGE, REASSIGN issue; sửa severity/dueDate/title | Engineer không có capability này chỉ tạo đề xuất (draft) |
| `issue.verify` | project | VERIFY_CLOSE, REOPEN | Actor khác assignee hiện tại; dual control |
| `technical.approve` | project | Duyệt tài liệu áp dụng, basis, method/rule version | Độc lập `org.admin` và `project.manage` |
| `model.read` | device + project | Snapshot, capture, focus trên máy/session đã enroll | Device ACTIVE và membership còn hiệu lực (chương22) |
| `model.approve` | project | ApproveChange | Không cấp cho người lập ChangeSet của cùng operation |
| `model.execute` | project + device | ExecuteChange | Cần approval token hợp lệ; agent và add-in kiểm lại |
| `skill.publish` | org hoặc project | Publish/revoke skill và tool version | Tách khỏi `technical.approve` |

Ánh xạ capability → transition issue nằm ở chương08; capability → operation API ở chương05.

## Hành vi UX dùng chung

- Header hiển thị project, mode, nguồn dữ liệu, user và scope đang làm việc. Đổi project/account đóng session context, bỏ response cũ, không rò draft/hội thoại.
- Tabs có `role=tab`, `aria-selected`, focus rõ, Arrow/Home/End. Dialog có focus trap, Esc/Cancel và guard nội dung chưa lưu. Trình đọc màn hình nhận status qua live region có tiết chế.
- Hành động dài có progress/cancel, job ID, thời điểm và message có thể xử lý. Tạo nút Retry chỉ khi operation cho phép.
- Bảng có loading, empty, filtered-empty, denied, partial và stale riêng. Không dùng một “không có dữ liệu” cho mọi trường hợp.
- Chat draft giữ theo user/project/workspace/topic; messages có context snapshot. Vào tab results rồi quay lại không mất câu đang gõ.
- Backend trả errors theo field và code; thông báo tiếng Việt cho người dùng, correlation ID cho hỗ trợ. Không đưa implementation logs vào flow sản phẩm mặc định.
- Mặc định tiếng Việt, thời gian UTC tại storage và timezone project ở UI. Date-only deadline giữ ngày lịch; không đổi thành 00:00 UTC gây lệch ngày.
- Feature chưa được triển khai hiển thị disabled với lý do; DEMO không dùng chung namespace dữ liệu production.

## Tiêu chí thành công

Release được chọn phải cho hai user thật hoàn thành review→assign→repair→verify trên cùng project; không có cross-project leak, lost updates hoặc focus sai tài liệu. Kết quả kỹ thuật phải truy được inputs/basis/source/method/tool version. Pilot đo tổng thời gian gồm thao tác, đọc kết quả và sửa lại; thời gian chờ AI đơn thuần không phải KPI sản phẩm. Mục tiêu tiết kiệm 25% của v1.1 giữ là giả thuyết cần paired pilot, không là kết quả đã đạt.

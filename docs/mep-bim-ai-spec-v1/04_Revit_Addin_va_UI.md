# 04 — Revit Add-in, trải nghiệm người dùng và thực thi

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> Điều hướng: [Mục lục](00_README.md) · [Dữ liệu](03_Mo_hinh_du_lieu.md) · [Tool](05_Tool_API_MCP.md) · [Kiểm thử](12_Kiem_thu_Nghiem_thu.md)

## 1. Phạm vi phiên bản đầu tiên

G1 cung cấp tab/panel ứng dụng, bảng dữ liệu, kiểm tra parameter, lập và áp dụng ChangeSet, QTO, export, nhật ký. Không cần hội thoại để hoàn thành các việc này. Agent bổ sung ở G3. G1 ghi parameter instance trên host; không sửa type, family document, group member bị ràng buộc, link hoặc hệ thống thiết kế tự do.

## 2. Màn hình và tiêu chí hành vi

| UI | Màn hình | Thành phần bắt buộc | Tiêu chí quan sát được |
|---|---|---|---|
| UI-01 | Bối cảnh dự án | Project, mode, Revit version, model, session, trạng thái kết nối | Đổi tài liệu Revit cập nhật banner; preview cũ không được áp dụng |
| UI-02 | Chọn phạm vi | Selection/tầng/hệ/category; host/link; phase; số phần tử | Hiển thị phạm vi bằng câu rõ; selection trống không biến thành all |
| UI-03 | Kết quả kiểm tra | Rule, phần tử, giá trị, mức độ, nguồn, lý do | Filter/sort không mất element_ref; click chọn đúng đối tượng |
| UI-04 | Xem trước thay đổi | Before/after, field, type, unit, source, excluded, metadata | Không có nút Apply nếu có lỗi blocking; sửa lựa chọn tạo preview mới |
| UI-05 | Tiến độ | Job state, completed/total, Cancel, chi tiết lỗi | Nêu rõ đã commit hay chưa; không hiển thị success chỉ vì AI nói xong |
| UI-06 | QTO | Profile, scope, group keys, units, exclusions, completeness | Có drill-down từ dòng tổng về tập occurrence |
| UI-07 | Kiến thức | Query, nguồn, page/time/clause, revision, trạng thái | Mở được đúng nguồn; không trộn nguồn dự án khác |
| UI-08 | Hội thoại | Yêu cầu, kế hoạch ngắn, tool progress, cần bổ sung, kết quả | Cùng hành vi/phạm vi với nút tool; không lộ suy luận nội bộ dài |
| UI-09 | Quản lý cấu hình | Parameter maps, rules, version, người duyệt | Người dùng thường không publish rule tổ chức |
| UI-10 | Lịch sử | Actor, job, plan, kết quả, chưa lưu/đã đối chiếu | Từ lịch sử truy được phần tử và phiên bản đầu vào |
| UI-11 | CAD review | Overlay, candidates, mapping, nguồn, trạng thái chưa đủ | Candidate thiếu cao độ/host chưa được đưa vào placement đã duyệt |
| UI-12 | Project basis | Nguồn áp dụng, giả thiết, đầu vào thiếu, người duyệt | Bản APPROVED không chỉnh tại chỗ; tạo revision mới |
| UI-13 | Skill Studio | Hội thoại/biểu mẫu, câu hỏi thiếu dữ liệu, workflow editor, nguồn, diff, test log, review và publish | Chuyên gia tạo/sửa ProcedureCard và draft Rule/Method bằng UI; AI không tự duyệt/publish; bản sửa phải review/regression trên hash mới; file 16 quy định chi tiết |

UI-01 đến UI-06/UI-09/UI-10 thuộc G1. UI-07/UI-13 G2; UI-08 G3; UI-12 G4; UI-11 G5. Hội thoại soạn kỹ năng G2 chỉ tạo đề xuất, không chạy Agent ghi model G3.

## 3. Quy tắc bảng và điều hướng

- Dùng phân trang hoặc virtualization. Export dựa trên ScopeSpec/profile đã chọn, không mặc nhiên chỉ các dòng đang hiển thị.
- Filter UI và phạm vi thực thi là hai khái niệm riêng. Nút “Dùng các dòng lọc làm phạm vi” phải chốt scope mới và số phần tử.
- Một dòng lỗi gắn element_ref có thể có nhiều rule findings. Tổng “phần tử lỗi” đếm distinct; tổng “lỗi” đếm findings.
- Phần tử trong linked model có thao tác highlight/zoom nếu phiên bản API hỗ trợ; nếu không, hiển thị tham chiếu và hướng dẫn tìm, không highlight đối tượng host khác.
- UI tiếng Việt, giữ thuật ngữ Revit bên cạnh khi hữu ích. Search tên không dấu được phép; so khớp mã kỹ thuật theo quy tắc explicit, không bỏ dấu vô điều kiện.
- Các cảnh báo có văn bản và biểu tượng, không chỉ màu. Mọi nút có nhãn; bàn phím Tab/Enter/Escape hoạt động. Kiểm tra Windows scaling 100%, 150%, 200%.

## 4. ScopeSpec bắt buộc

Các trường: model_binding, mode, selector, explicit_element_refs hoặc filters, host_link_policy, phase_id, design_option_policy, category_allowlist, captured_at, scope_hash. Không dựa vào selection đang thay đổi trong quá trình job chạy.

Đối với scope toàn tầng, quy tắc gán tầng phải được chọn: level parameter hay không gian/vị trí; không lẫn hai cách trong cùng báo cáo. Phần tử không xác định được tầng nằm trong nhóm UNKNOWN và có count riêng.

## 5. Parameter resolution

Dùng shared parameter GUID hoặc built-in identifier tương thích adapter. Parameter tên giống nhau nhưng khác GUID phải được phân biệt. Với project parameter chưa có định danh ổn định, map tường minh và lưu binding; không tự chọn tham số đầu tiên trùng tên.

Preflight kiểm tra category binding, instance/type, storage type, read-only, formula/global association khi có, group/option state, đơn vị, giá trị allowed. Tool G1 chỉ ghi parameter nằm trong allowlist do project config đã duyệt. Xóa giá trị hiện có cần lựa chọn explicit.

## 6. Trình tự ghi atomic

1. Đọc snapshot hợp lệ, tạo ChangeSet và các postcondition.
2. Hiển thị before/after, danh sách excluded và metadata receipt. Excluded được xử lý trước duyệt; không âm thầm skip khi chạy.
3. Kỹ sư duyệt exact plan_hash; expiry đề xuất 10 phút; người duyệt có quyền ở thời điểm thực thi.
4. Xếp hàng vào đúng adapter/session. Mỗi tài liệu chỉ một tác vụ ghi của ứng dụng tại một thời điểm.
5. External Event tới lượt: xác thực document active, session, epoch, quyền, element tồn tại, before-values và phiên bản rule.
6. Model workshared: xác minh khả năng edit thật. Ownership cache không được coi là đủ. Nếu không thể sở hữu toàn phạm vi atomic, hủy trước ghi; không tự checkout toàn workset hay Sync. [S08](15_Nguon_tham_khao.md)
7. Mở Transaction, áp dụng các trường cho phép, regenerate khi cần, kiểm tra các postcondition có thể kiểm tra trước commit, ghi receipt.
8. Commit và chờ trạng thái cuối cùng theo cơ chế failure handling. Không báo thành công khi còn Pending/chờ Revit xử lý. Không xóa toàn bộ warning để ép commit. [S04, S09](15_Nguon_tham_khao.md)
9. Đọc lại giá trị; ghi kết quả chính xác. Bất thường sau commit chuyển NEEDS_RECONCILIATION; không gọi RollBack trên Transaction đã commit để hứa hoàn tác.
10. UI báo changed_in_session, saved_state=UNKNOWN/NOT_SAVED nếu chưa có bằng chứng Save. Không gộp “thay đổi thành công” và “đã lưu central”.

## 7. State machine job

```mermaid
stateDiagram-v2
    [*] --> Validating
    Validating --> NeedsInput: Thiếu dữ liệu
    NeedsInput --> Validating: Bổ sung
    Validating --> Preview: Đủ điều kiện
    Preview --> Approved: Duyệt đúng phiên bản
    Approved --> Queued
    Queued --> Executing: Preflight đạt
    Queued --> Obsolete: Bối cảnh đổi
    Executing --> Verifying: Commit có kết quả
    Executing --> Reconciling: Mất ACK
    Verifying --> Succeeded: Postcondition đạt
    Verifying --> Reconciling: Không đủ bằng chứng
    Executing --> Failed: Rollback xác nhận
    Reconciling --> Succeeded: Đối chiếu khớp
```

Tên trạng thái hiển thị có thể dịch. Giá trị máy trong Job registry phải thống nhất: VALIDATING, AWAITING_INPUT, PREVIEW_READY, AWAITING_APPROVAL, APPROVED, QUEUED, EXECUTING, WAITING_FAILURE_HANDLING, VERIFYING, SUCCEEDED, FAILED, CANCELLED, PARTIAL, NEEDS_RECONCILIATION, OBSOLETE. PARTIAL chỉ cho workflow gồm các ChangeSet đã tách rõ, không cho một atomic ChangeSet.

## 8. Hủy, timeout và tiến trình dài

- Trước ghi: Cancel làm job CANCELLED, không đổi model.
- Trong Transaction: đánh dấu yêu cầu hủy; adapter xử lý tại điểm an toàn, rollback nếu chưa commit. Không kill thread của Revit.
- Sau commit: không gọi đó là cancelled/no change; hiển thị hoàn thành và cung cấp quy trình undo hoặc tạo ChangeSet bù riêng.
- External Event đang chờ Revit bận quá 60 giây: báo trạng thái chờ, không tự tạo yêu cầu ghi thứ hai. Người dùng có thể hủy trước bắt đầu.
- Reader chia work theo lượt để UI còn phản hồi, nhưng snapshot nhiều lượt phải giữ tính nhất quán bằng epoch.

## 9. Undo, Redo, thay tài liệu

Một ChangeSet tạo đúng một mục Undo có tên job/lô và gồm cả receipt metadata. UI-04/05 hiển thị tổng số lô và số lần Undo tương ứng; một lần Undo chỉ hoàn tác lô cuối còn trên undo stack, không phải mọi lô của workflow. Không có thao tác âm thầm gộp Undo qua thời gian chờ review. Audit vẫn giữ bản ghi REVERTED_BY_USER và làm stale dependency; file 02 mục 6 là hợp đồng batch chung.

DocumentChanged dùng để nhận biết commit/undo/redo và làm stale dữ liệu; đây là sự kiện chỉ đọc, không phải chỗ gọi ghi tiếp. [S07](15_Nguon_tham_khao.md)

Preview G1 hết hiệu lực khi bất kỳ thay đổi model được theo dõi làm epoch đổi. Cách bảo thủ này có thể yêu cầu preview lại cả khi phần tử ngoài scope thay đổi; tối ưu invalidation theo dependency là cải tiến sau, không được thay bằng bỏ qua kiểm tra.

## 10. Checklist nghiệm thu Add-in

- Cài/gỡ không ảnh hưởng Add-in khác; lỗi Worker được hiển thị có mã hỗ trợ.
- 100% ca ghi critical AT-015–AT-021, AT-055–AT-058 đạt trên build Revit đã chốt.
- Bằng chứng gồm model trước/sau, bảng diff, audit event và video thao tác lỗi điển hình.
- Người khác tái chạy từ hướng dẫn test, không cần tác giả can thiệp thủ công ngoài kịch bản.

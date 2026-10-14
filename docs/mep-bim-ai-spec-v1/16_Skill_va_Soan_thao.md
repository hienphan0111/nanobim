# 16 — Skill Studio và soạn thảo tri thức thực thi

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải tính năng đã triển khai.
> [Mục lục](00_README.md) · [Kho kiến thức](06_Kho_kien_thuc_RAG.md) · [Tool registry](05_Tool_API_MCP.md) · [Nghiệm thu](12_Kiem_thu_Nghiem_thu.md)

## 1. Phạm vi và đầu ra

REQ-074, UI-13, T-055, AT-074. G2 phải cung cấp công cụ để chuyên gia tạo và sửa kỹ năng trong sản phẩm. Luồng: mô tả/hội thoại hoặc nguồn đã nhập → AI hỏi lại phần thiếu → chuyên gia chỉnh workflow → tạo Skill/ProcedureCard và draft Rule/Method → chạy regression → review → publish. Có thể hoàn thành soạn thảo qua biểu mẫu khi AI không khả dụng.

G2 chỉ thực thi các tool/rule đã đăng ký và đã qua gate; CalculationMethod thật dùng TOOL-15 phải đạt G4/AT-043, placement phải đạt G5, routing phải đạt G7. Skill Studio không tự mở các capability này. “Sinh tool” trong UI nghĩa tạo ToolProposal để đội phát triển triển khai, review và đăng ký; không compile/load mã AI vào runtime.

## 2. Mô hình SkillVersion

| Trường | Hợp đồng |
|---|---|
| Identity và scope | skill_id bất biến, version, tenant_id, project_id hoặc scope tổ chức, owner, title, discipline, mode |
| Revision | draft_revision để kiểm tra cập nhật đồng thời; content_hash khóa nội dung sau submit; supersedes_version khi sửa bản cũ |
| Nội dung | purpose, applicability, required inputs với type/unit/domain/provenance, outputs, preconditions, postconditions, exceptions |
| Workflow | step_id, loại bước, phụ thuộc, input/output mapping, điều kiện chuyển bước, checkpoint, timeout/call budget |
| Dependency | ProcedureCard/Rule/Method/source revision refs; tool_id + exact version + schema/capability version + risk; không dùng latest |
| Thực thi | GUIDE_ONLY hoặc EXECUTABLE; GUIDE_ONLY không được runtime chọn để chạy tool; bước chưa có capability là blocker cho EXECUTABLE |
| Bằng chứng | source anchors, test suite/version/hash, regression run + actual/expected, tool versions, reviewer/approver và ngày |
| Vòng đời | state, review decisions, publication record, revoke reason, audit refs; quyền duyệt/publish không nằm trong prompt |

ProcedureCard là nội dung nghiệp vụ có revision, được SkillVersion tham chiếu; Rule/Method vẫn có version và hợp đồng riêng. Publish skill không tự publish các dependency draft. Bản draft giữ nguyên origin_status và review_status của từng giá trị. Khi phê duyệt suy luận, origin vẫn INFERRED.

Các bước G2 hỗ trợ: nhận input, hỏi thiếu dữ liệu, đọc nguồn, tính/kiểm tra bằng rule hoặc tool xác định đã đăng ký, trình review và tạo artifact. Workflow là đồ thị hữu hạn không có vòng lặp tùy ý; mọi nhánh có điều kiện typed, điểm dừng và output contract. Không nhận shell, SQL hay C#/Python tùy ý làm loại bước.

## 3. Vòng đời và ranh giới publish

| Chuyển trạng thái | Ai thực hiện | Điều kiện và tác động |
|---|---|---|
| Tạo/sửa DRAFT | Engineer/KB được cấp quyền; AI chỉ đề xuất | Kiểm tra draft_revision để không ghi đè chỉnh sửa đồng thời; lưu diff và nguồn |
| DRAFT → REVIEW_REQUIRED | Tác giả submit | Đủ schema/nguồn/inputs/tests; tạo revision và content_hash bất biến |
| REVIEW_REQUIRED → APPROVED | Reviewer có thẩm quyền | Review nghiệp vụ + regression PASS trên đúng hash/dependency/tool versions; không còn critical missing/stale |
| REVIEW_REQUIRED → REJECTED | Reviewer | Ghi lý do; sửa bằng revision DRAFT mới, không sửa snapshot đã review |
| APPROVED → PUBLISHED | BIM Admin/publisher được cấp quyền | Kiểm lại quyền, hash, regression, nguồn và capability; publish record pin mọi dependency |
| PUBLISHED → SUPERSEDED | Publisher khi bản kế tiếp đã publish | Bản cũ giữ nguyên để giải thích job lịch sử; job mới chọn bản được policy cho phép |
| APPROVED/PUBLISHED → REVOKED | Reviewer/publisher theo policy | Ghi lý do và ảnh hưởng; chặn job mới, đánh dấu downstream stale khi phù hợp |

Sửa workflow, input/output, formula, nguồn, tool version, fixture hoặc expected result sau submit luôn tạo revision mới và bỏ hiệu lực approval/regression cũ đối với bản mới. Không có thao tác “sửa nhanh bản published”. Thay đổi tên hiển thị cũng có audit và version nếu nằm trong content_hash.

Phân quyền được kiểm tra tại control plane. AI không approve/publish, không cấp role, không tự xác nhận test PASS. Người kiêm vai trò trong pilot phải được ScopeBaseline cho phép và audit ghi rõ; không gọi đó là review độc lập.

## 4. UI-13 và công việc của chuyên gia

| Vùng giao diện | Hành vi bắt buộc |
|---|---|
| Mô tả và hỏi lại | Chọn project/mode/scope; đưa nguồn; AI liệt kê required inputs thiếu, không tự đặt giá trị critical |
| Editor procedure/workflow | Thêm/sửa/sắp bước, inputs/units, mapping, ngoại lệ, checkpoint và expected outputs bằng UI; xem source cạnh nội dung |
| Diff và dependency | So revision cũ/mới, xem tool/capability version, rule/method/source refs và trạng thái thiếu/hết quyền/stale |
| Test và nhật ký lỗi | Chạy fixture/dry-run; xem expected vs actual, step/tool/error code, correlation, log đã redact; không đưa test ghi vào model production |
| Đề xuất của AI | Mỗi đề xuất gắn lỗi/bằng chứng, phạm vi thay đổi; người dùng chọn nhận hoặc bỏ, tạo draft revision |
| Review/publish | Hiển thị hash, regression, người có quyền và blockers; không dùng lời chat “đã duyệt” làm approval |
| Lịch sử | Xem version đã publish, revoke/supersede, jobs dùng bản nào; không xóa lịch sử bằng nút sửa |

## 5. Hợp đồng control plane và tool registry

Mọi thao tác soạn thảo nhận identity đã xác thực, skill_id, project/scope và expected draft_revision hoặc content_hash; trả revision/hash/state, dependency validation, errors và audit_ref. Cập nhật dựa trên revision cũ trả conflict, giữ cả lịch sử và yêu cầu tải diff; không last-write-wins âm thầm.

Tạo ToolProposal phải ghi mục đích, input/output schemas, units, risk/side effects, permission/capability, timeout/retry, fixtures và source evidence. Trạng thái proposal không phải trạng thái tool registry. TL/REV/DATA triển khai qua quy trình release T-011; tool mới cần ID/task/AT/gate riêng theo file 01 mục 8. Skill chỉ tham chiếu tool đã đăng ký; proposal chưa triển khai là blocker cho publish EXECUTABLE.

Regression của skill pin suite + fixture hashes + tool versions + content_hash; test log lưu actual outputs và người review. Tool/schema thay đổi hoặc bị thu hồi thì lần dùng tiếp theo phải kiểm tra lại. Publish version mới không đổi các version mà job đang chạy đã pin; revoke quyền/nguồn/capability vẫn được kiểm tra tại mỗi boundary. Không ngắt Transaction đang chạy; đối chiếu rồi dừng ở checkpoint an toàn.

Runtime G3 chỉ dùng SkillVersion PUBLISHED, EXECUTABLE và hợp lệ với mode/scope/tenant/capability hiện tại. Một bước ghi model vẫn phải tạo ChangeSet → preview → approval theo hash → TOOL-07 → verify. Approval của SkillVersion chỉ duyệt phương pháp, không duyệt mọi thay đổi model về sau.

## 6. Regression và fixture tối thiểu

FIX-SKILL-A gồm một procedure có nguồn từ video, một rule thông tin, một method draft chưa có executor G4, hai revision workflow và các ca sai quyền/hash/stale/tool missing. Test suite có happy path và negative/edge cases; bổ sung ca từ nhật ký lỗi trước publish bản sửa.

AT-074 phải chứng minh chuyên gia hoàn thành tạo–sửa–submit–review–test–publish từ UI; bản published v1 giữ nguyên khi soạn v2; v2 chưa regression không publish được; regression thất bại không thể bị AI đổi thành PASS; đổi expected output làm invalid review/test cũ. Bản v2 đạt được publish với audit và dependency pin; job lịch sử vẫn truy được v1.

Ca critical: từ chối publisher sai quyền; chặn script/tool chưa đăng ký; chặn method G4 trên lane G2; chặn ghi khi chưa có approval ChangeSet; nguồn bị revoke không được tiếp tục dùng. Việc publish GUIDE_ONLY được gắn rõ và không được liệt kê như một skill thực thi. Runtime G3 chạy lại các subcase liên quan cùng AT-035/039/062.

## 7. Điều kiện hoàn thành G2

T-055 bàn giao UI-13, version store/control plane, dependency validator, regression runner và evidence AT-074; T-027 ký gate khi luồng chuyên gia thực hiện được và các case critical đạt. Đây là phạm vi đề xuất v1.1 theo DEC-20, phải được đưa vào ScopeBaseline trước giao việc; nếu PO thay đổi phạm vi, cập nhật PRD/backlog/AT/traceability cùng nhau, không âm thầm bỏ UI rồi báo G2 đạt.

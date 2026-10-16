> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 09 — Kiểm tra mô hình và review hồ sơ

![Hai workspace và pipeline kết quả](../diagrams/06-review-workspaces.svg)

## Bố cục chung

Workspace có 2 panel kéo được: trái là nguồn, phải là chatbot; tab **Kết quả** giữ run/list/detail riêng. Desktop đề xuất tỷ lệ 42/58, min panel320px; khi viewport hẹp xếp dọc hoặc source drawer có nhãn. Header luôn hiện project/source/version/connection; CTA kiểm tra xác định scope rõ. Chat history/draft scoped user+project+workspace+source/topic; request cũ không được đẩy vào source mới.

Kiểm tra mô hình: list bound models theo discipline/floor/search, per-file session status và snapshot freshness. “Chọn model” không tự chạy check. “Kiểm tra” mở scope/ruleset summary rồi start job; chat có thể đề xuất cùng command nhưng không bỏ qua confirmation về scope nếu thay đổi.

Review hồ sơ: list doc code/name/type/discipline/revision/owner/readiness. MCP badge chỉ mô tả model tham chiếu; PDF có thể review đầy đủ manual khi Revit đóng. Viewer xác thực page manifest và pin coordinates. P3 chỉ xem PDF/HTML/report tĩnh đã nhập, calcRunId=null. Report generated từ Worksheet/CalculationRun là capability P5, không nằm exit gate P3.

## ReviewRun và kết quả

Job states QUEUED/RUNNING/SUCCEEDED/PARTIAL/FAILED/CANCEL_REQUESTED/CANCELLED. Snapshot thiếu coverage → run PARTIAL hoặc FAILED theo required inputs. Rule result PASS/FAIL/NOT_APPLICABLE/NOT_EVALUATED; không lấy “0 findings” làm PASS khi mọi rule NOT_EVALUATED. Coverage tách expected/read/evaluated/unsupported/failed counts, tính theo unit phù hợp (elements/pages/rules), không trộn mẫu số.

Model rule baseline P3: required parameter, allowed enum, bounded regex, unique theo scoped key, conditional implication. RuleVersion có applicability, input fields, expression AST allowlist, severity, message, source basis và test fixtures; không arbitrary eval. Timeout/regex budget phải có. Result row: rule/version, actual/expected, source ref, element occurrence/page, evidence, confidence nếu AI, disposition và issue link.

Tab kết quả giữ run selector, coverage/stale banner, filters floor/discipline/rule/severity/status. Detail mở source/capture/tạo issue; export manifest ghi run/scope/rule/basis hash và coverage. Rescan tạo run mới, fingerprint so sánh chỉ nếu lineage/scope tương thích; missing ở partial scan không là resolved.

## Review hồ sơ cụ thể

Kết quả gồm issues đã xác nhận và đề xuất AI ở nhóm phân biệt. Chọn issue mở đúng revision/page/pin ở viewer bên cạnh; registry thiếu bản cũ dùng ảnh evidence với cảnh báo, không tải latest thay thế. Đổi page xóa selection pin thuộc page cũ. Reviewer có thể tạo issue bằng pin hoặc report page; assignee chỉ xử lý theo quyền. Không cần provider để xem PDF/tạo issue/filter/submit.

AI P4: extraction đủ quyền → page/text/image chunks → retrieval/evaluation → proposals có page/region/source/confidence/limitations. Người review accept proposal mới tạo finding/issue; reject có lý do cho evaluation. AI không kết luận hồ sơ đáp ứng toàn bộ tiêu chuẩn từ vài trang, không tự close issue. Page OCR thất bại giữ NOT_EVALUATED. Nội dung tài liệu chỉ là data, không là lệnh cho agent.

## Geometry/connectivity P6

Broad-phase bbox collision chỉ là candidates; narrow-phase và clearance/tolerance theo rule mới xác nhận clash. Physical connector, logical connector, expected terminal và open end cần fixture riêng; không tất cả đầu hở là lỗi. Unsupported solids/links/coordinates báo coverage gap. Benchmark model nhỏ/vừa/lớn và repeated linked instances trước mở capability.

## Geometry scope/budget v2.1

Mặc định chọn View, Level, System hoặc Selection; không dùng ALL_MODEL ngầm. `EstimateGeometryRequest` chạy lightweight count/index trước tessellation toàn phần, trả element/solid/connector counts, unknown counts, memory/time estimate, scopeHash, epoch và policyHash. Nếu không thể đếm exact mà cần probe, trả upper-bound estimate và confidence; unknown required count chặn ALL_MODEL, không giả số0. Cùng policy áp dụng geometry-derived QTO.

`ALL_MODEL` phải có estimate COMPLETE/KNOWN, explicit user confirmation và counts trong GeometryBudgetPolicy đã duyệt. Baseline policy đề xuất5.000 elements,20.000 solids,100.000 connectors,512MiB worker incremental memory; estimate timeout30s. Đây là admission limits đề xuất, không claim benchmark/SLA. Vượt limits: SCOPE_TOO_LARGE, gợi ý chia Level/System/View; không tự tăng budget. Estimate expires5 phút hoặc ngay khi epoch/scope/policy đổi; missing=GEOMETRY_ESTIMATE_REQUIRED, changed=GEOMETRY_ESTIMATE_STALE. Capability vẫn disabled đến khi DEC2-09 và live fixtures chứng minh budget phù hợp. Internal Revit geometry extraction chia checkpoint, dữ liệu live objects không rời API thread.

## Viewer production trong Electron
PDF.js dùng worker/assets đã pin, app annotation layer giữ page/revision/crop/rotation coordinates. HTML report sandbox không có native bridge. Tables sử dụng pagination và virtualization; không đọc hết mô hình chỉ để cuộn danh sách. Fixtures viewer phải kiểm IME/keyboard, DPI100/150/200%, stale revision và renderer reload; chi tiết chương22.

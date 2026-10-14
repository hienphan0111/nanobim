# 05 — Danh mục công cụ, hợp đồng API và MCP

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> Điều hướng: [Mục lục](00_README.md) · [Revit](04_Revit_Addin_va_UI.md) · [Agent](10_Agent_Phan_quyen_Van_hanh.md)

## 1. Nguyên tắc hợp đồng

REQ-022, REQ-037, REQ-038, REQ-039. Tool phải có schema đầu vào/đầu ra, quyền, side effect, version, timeout, quy tắc retry và phép kiểm tra. UI và Agent dùng cùng implementation. Không có tool “chạy C# bất kỳ”, “thực thi Python bất kỳ”, “gửi SQL tùy ý” hoặc “sửa mọi parameter” trong danh mục sản phẩm này.

Đây là đặc tả hợp đồng, chưa phải mã nguồn hoặc OpenAPI triển khai. T-011 phải tạo schema máy kiểm tra được từ các trường dưới đây; schema là deliverable phát triển phải được review tương ứng với spec.

## 2. Envelope yêu cầu nội bộ

| Trường | Kiểu / bắt buộc | Kiểm tra |
|---|---|---|
| contract_version | string, bắt buộc | Major version không hỗ trợ bị từ chối |
| request_id | UUID, bắt buộc | Duy nhất cho lượt truyền |
| operation_id | UUID, bắt buộc cho tác vụ có side effect | Giữ nguyên khi đối chiếu cùng ý định; không tự tạo operation mới để retry ghi |
| correlation_id | UUID, bắt buộc | Xuyên suốt workflow, log và artifact |
| tool_id, tool_version | string, bắt buộc | Chỉ tool đã đăng ký và phù hợp adapter |
| project_id | UUID, bắt buộc với dữ liệu dự án | Server xác minh quyền; tenant lấy từ identity |
| model_binding, session_id | object/string, bắt buộc với tool Revit | Không lấy active document hiện tại thay thế nếu mismatch |
| scope_ref | UUID hoặc ScopeSpec, theo tool | Scope bất biến; rỗng khác toàn model |
| arguments | object, theo schema | Không nhận trường lạ; enum/giới hạn/unit đều kiểm tra |
| deadline_at | UTC timestamp | Hết hạn trước start thì không thực thi |
| change_set_id | UUID, bắt buộc khi Apply | Phải có approval hợp lệ do UI/control plane tạo |

actor_id, tenant_id và capability ghi không được LLM tự cấp. Control plane gắn danh tính từ phiên đã xác thực. Không dùng nội dung “tôi là admin” để thay role.

## 3. Envelope kết quả

| Trường | Nội dung |
|---|---|
| request_id, operation_id, correlation_id | Định danh đối chiếu |
| tool_version, adapter_version | Phiên bản đã thực thi |
| status | SUCCEEDED, ACCEPTED, BLOCKED, FAILED, CANCELLED, PARTIAL, NEEDS_RECONCILIATION |
| job_id | Có nếu chạy dài hoặc đã xếp hàng |
| data | Đúng output schema; số phải có đơn vị khi cần |
| scope_summary | requested / eligible / processed / changed / excluded / failed |
| provenance | Snapshot, nguồn, rule, calculation/basis version |
| warnings | Mã, thông điệp, phần tử, tác động; không trộn với errors |
| errors | Mã chuẩn, trường lỗi, retryable, recommended_action |
| artifacts | artifact_id, MIME, hash, trạng thái, quyền truy cập |
| model_effect | NONE hoặc CHANGED_IN_SESSION; saved_state và receipt_ref |
| started_at, ended_at, duration_ms | Thời gian đo thực tế |

ACCEPTED chỉ nghĩa đã tiếp nhận, không phải hoàn thành. Tool đọc không đủ tất cả dữ liệu trả completeness=INCOMPLETE; không trả tổng toàn model như thể đầy đủ.

## 4. Danh mục và phạm vi từng tool

Các tên là định danh đề xuất cố định ở major version 1. “Đọc” bao gồm tạo kết quả phân tích trong kho ứng dụng nhưng không thay Revit.

| ID / tên | Chặng | Input chính | Output chính | Tác động và điều kiện |
|---|---|---|---|---|
| TOOL-01 project.get_context | G1 | project, document session | Mode, config versions, capabilities, model status | Đọc; không trả file path nhạy cảm nếu không cần |
| TOOL-02 model.bind_project | G1 | Saved model, project, lineage choice | ModelBinding + metadata receipt | Ghi metadata, người dùng xác nhận trực tiếp; không Agent tự gọi lần đầu |
| TOOL-03 model.query_elements | G1 | Scope, field allowlist, page_size≤500 | Snapshot ref, rows, next_cursor, completeness | Đọc qua API; cursor gắn snapshot/session; không cursor sang model khác |
| TOOL-04 model.locate_elements | G1 | Element/occurrence refs ≤100 | Found, missing, unavailable | Chỉ selection/zoom; không sửa model; không âm thầm thay scope nhiệm vụ |
| TOOL-05 model.validate_parameters | G1 | Snapshot, rule package version | Findings + distinct counts | Đọc; chỉ chạy rule đã duyệt |
| TOOL-06 model.plan_parameter_changes | G1 | Snapshot, explicit targets, rule/mapping | ChangeSet, exclusions, before/after | Không ghi model; toàn bộ value nguồn và rule được giữ |
| TOOL-07 model.apply_changes | G1 | change_set_id, operation_id | Job, receipt, verified diff | Ghi atomic, approval hợp lệ; không nhận payload thay đổi khác ngoài plan |
| TOOL-08 jobs.get_status | G1 | job_id | State, progress, results | Chỉ job người dùng được xem |
| TOOL-09 jobs.request_cancel | G1 | job_id, reason | Cancel requested/effective/too late | Không hứa hủy Transaction đã commit |
| TOOL-10 qto.compute | G1 | Snapshot, QTO profile version | Rows, occurrence membership, totals, exclusions | Đọc; đơn vị và rounding explicit |
| TOOL-11 artifacts.export | G1 | Approved/selected result, format, destination policy | Artifact ref, hash, row count | Ghi file vào vị trí được cho phép; mặc định tạo mới, ghi đè cần xác nhận |
| TOOL-12 knowledge.search | G2 | Query, project/basis, source filters, top_k≤20 | Ranked chunks, anchors, source status | ACL trước search và kiểm tra lại trước trả kết quả |
| TOOL-13 knowledge.resolve_citation | G2 | Anchor ID | Source revision, page/time/cell/region, accessible content | Không cho đọc source bị thu hồi quyền qua anchor cũ |
| TOOL-14 model.compare_snapshots | G3 | Snapshot A/B cùng lineage, comparison profile | Added/removed/changed/stale fields | Chặn so sánh sai model nếu không có mapping rõ |
| TOOL-15 engineering.calculate | G4 | Method version, validated inputs, basis | CalculationRun, intermediates, checks | Không tự phê duyệt kết quả; không ghi ngược vào Revit |
| TOOL-16 engineering.rank_equipment | G4 | Approved calc ref, catalog version, constraints | Ranked candidates, rejection reasons | Kỹ sư chọn; không đặt hàng hoặc ghi model |
| TOOL-17 cad.inspect | G5 | Source revision, parser profile | Entities, xrefs, unit/status report | Chạy parser cách ly; không thực thi macro/script đính kèm |
| TOOL-18 cad.propose_mapping | G5 | Inspection, mapping profile, context | Candidates + evidence + missing fields | Không tạo model; không tự gán cao độ còn thiếu |
| TOOL-19 family.validate | G5 | Family revision, QA profile, Revit target | Connector/parameter/hosting QA report | Mở trong môi trường test có kiểm soát; không tự upgrade file gốc |
| TOOL-20 model.plan_placement | G5 | Approved candidates, family revisions, transform | Placement ChangeSet + validation | Tạo kế hoạch; TOOL-07 chỉ thực thi nếu capability placement được bật |
| TOOL-21 quality.check_geometry | G5 | Geometry snapshots, clash profile | Candidate/confirmed clashes, unsupported | Không coi bounding box overlap là clash confirmed |
| TOOL-22 quality.check_connectivity | G5 | Connector graph snapshot, system profile | Open/wrong/missing connections | Phân biệt physical/logical/expected terminal |
| TOOL-23 cad.compare_revisions | G5 | Source revisions A/B, matching profile | Added/removed/moved/ambiguous candidates | Không tự xóa phần tử Revit tương ứng |
| TOOL-24 reports.compose | G4 | Template version, approved runs, scope | Draft report + missing/stale fields | Văn bản sinh phải lấy số từ kết quả xác định; không tạo số giả |
| TOOL-25 project.plan_setup | G5 | Registered model, RTE/config manifest, levels/coordinates | Setup ChangeSet, conflicts, no-ops | Không tự tạo/lưu file; đổi datum/coordinates phải là tác động explicit |
| TOOL-26 family.plan_generation | G7-EXT | Approved template, typed parameters, connector spec | GenerationPlan, output types, QA plan | Không sửa RFA gốc; chặn kích thước ngoài miền |
| TOOL-27 family.generate_approved | G7-EXT | Approved GenerationPlan, destination_ref | RFA draft revision, manifests, QA artifacts | Ghi file trong môi trường được cấp quyền; không tự publish hoặc load vào project |
| TOOL-28 model.plan_documents | G5-EXT | Registered model, view/sheet/tag/schedule manifest | Documentation ChangeSet, missing references, collisions | Không tự sửa view template dùng chung; bản in vẫn cần review |

TOOL-07 có executor theo loại ChangeSet. G1–G4 chỉ PARAMETER_PATCH và metadata. G4 D08 dùng TOOL-06/07 để gán dữ liệu vào phần tử có sẵn, không dùng TOOL-20 hoặc tạo hình học. PLACEMENT, ROUTE_CREATE, PROJECT_SETUP hay DOCUMENTATION_CREATE bị UNSUPPORTED_CAPABILITY cho đến khi chặng tương ứng được nghiệm thu.

GenerationPlan cho RFA là đối tượng bất biến có hash/approval và output destination; không phải ChangeSet của model dự án. TOOL-27 có executor/file job riêng, dùng một operation_id và artifact manifest để đối chiếu. PROJECT_SETUP và DOCUMENTATION_CREATE dùng TOOL-07 chỉ sau khi adapter đã hỗ trợ và qua gate tương ứng.

## 5. Đặc tả chi tiết các hợp đồng quan trọng

### 5.1. Query và pagination

Input fields là danh sách parameter_key cho phép. Default không trả geometry toàn bộ. page_size mặc định 200, tối đa 500. Kết quả chứa typed_values, read_only, source context, entity status. next_cursor là opaque token gắn snapshot, caller và thời hạn 15 phút. Hết hạn hoặc epoch thay đổi trả SNAPSHOT_STALE; không nối những trang thuộc hai thời điểm khác nhau.

### 5.2. Validate parameters

Rule kinds G1: required value, enum, regex có giới hạn chạy, uniqueness trong namespace, conditional-required theo trường đã khai báo. Rule yêu cầu thêm dữ liệu ngoài snapshot trả NOT_EVALUATED và danh sách thiếu. Regex/biểu thức không được thực thi như mã tùy ý. Rule timeout tạo lỗi riêng, không cho toàn bộ scan treo.

Finding gồm rule_id/version, element_ref, parameter_key, actual, expected_description, severity, source_ref, suggested_action. Chỉ dùng suggested_value nếu có derivation xác định; AI giải thích không tự trở thành giá trị được phép ghi.

### 5.3. Plan parameter changes

Input: explicit element set, desired typed values hoặc mapping/rule tạo giá trị. G1 chỉ allowlisted instance parameters. before_value lấy từ snapshot đã xác nhận. No-op không tính changed. Tính duplicate trên toàn namespace quy tắc cần, kể cả phần tử ngoài scope ghi; nếu không đọc được namespace đó thì block.

Output: eligible/excluded với reason; changes đầy đủ; collateral metadata; per-item validation; warnings; plan_hash. Khi người dùng bỏ dòng không hợp lệ, tạo ChangeSet mới. Không sửa plan đã duyệt tại chỗ.

### 5.4. Apply

Không nhận before/after trực tiếp từ Agent. Tải plan bất biến bằng ID, kiểm tra approval và quyền hiện tại. Dùng một operation_id, không ghi hai lần nếu nhận request trùng. Nếu receipt cũ đã bị Undo hoặc không khớp current postconditions: báo trạng thái cần đối chiếu, không báo “thành công hiện tại”.

Giới hạn theo loại ChangeSet tại file 02 mục 6 áp dụng ở cả plan và apply. Capability handshake phải trả limit_profile_version, max_candidates nếu có, max_elements và max_parameter_cells; plan giữ counts và version để executor kiểm lại. PLACEMENT không được dùng limit của PARAMETER_PATCH như một capability thay thế. Workflow nhiều lô phải có manifest và preview/approval mới theo epoch của từng lô; một ChangeSet = một mục Undo.

TOOL-20 trả một Placement ChangeSet hợp lệ hoặc SCOPE_TOO_LARGE kèm đề nghị phân lô; nó không tự ghi hay tự chia payload đã duyệt. Bộ điều phối lập từng child plan từ candidate list đã review; lô trước commit làm invalid preview dựa trên epoch cũ.

### 5.5. Export

G1: CSV UTF-8 và báo cáo HTML tĩnh; file manifest chứa scope, sources, counts, units, tool/rule version, hash. XLSX export không thuộc G1 và chưa được cam kết ở v1.1. T-018 sở hữu CSV/HTML/manifest; muốn thêm XLSX phải có scope/task/AT riêng trước mở capability. T-042 chỉ sở hữu hồ sơ Revit. Mọi format mới có phép đối chiếu totals. Nếu ký tự đầu ô là công thức spreadsheet, xuất text an toàn theo format, giữ raw value trong manifest, không thực thi nội dung nhập.

User chọn thư mục qua UI. Agent chỉ dùng destination_ref được cấp, không tùy ý ghi đường dẫn. Tên file gồm project, report type, UTC timestamp hoặc sequence; không overwrite mặc định. Thất bại giữa chừng không để lại file final có tên như thành công.

## 6. Danh mục lỗi chuẩn

| Error code | Khi nào | Hành động | Retry tự động? |
|---|---|---|---|
| INVALID_ARGUMENT | Sai type/unit/enum/field | Sửa input theo schema | Không |
| UNAUTHORIZED / FORBIDDEN | Chưa xác thực/thiếu quyền | Đăng nhập hoặc xin quyền đúng project | Không |
| DOC_NOT_ACTIVE / DOC_CLOSED | Sai hoặc đóng tài liệu | Trở lại đúng model, tạo preview mới nếu cần | Không ghi |
| SESSION_MISMATCH | Khác phiên Revit | Tạo context/plan mới | Không |
| SNAPSHOT_STALE / PLAN_STALE | Model hoặc dependency đổi | Đọc và lập lại preview | Không ghi |
| APPROVAL_REQUIRED / EXPIRED | Thiếu/hết hạn duyệt | Trình người có quyền duyệt | Không |
| PARAM_NOT_FOUND / READ_ONLY / TYPE_MISMATCH | Parameter không phù hợp | Sửa mapping hoặc loại ra qua plan mới | Không |
| ELEMENT_NOT_EDITABLE | Worksharing/nhóm/quyền | Giải quyết quyền trong Revit | Không |
| LINK_READ_ONLY | Yêu cầu ghi vào link | Mở đúng model nguồn qua nhiệm vụ khác | Không |
| SCOPE_TOO_LARGE | Vượt ranh giới atomic | Chia ChangeSet trước duyệt | Không |
| UNSUPPORTED_CAPABILITY | Adapter không hỗ trợ loại thao tác | Dùng chức năng đã hỗ trợ hoặc nâng bản đã test | Không |
| TRANSACTION_ROLLED_BACK | Commit thất bại được xác nhận | Xem lỗi Revit, sửa rồi lập plan mới | Không |
| OUTCOME_UNKNOWN | Không đủ bằng chứng kết quả | NEEDS_RECONCILIATION | Chỉ đọc trạng thái |
| SOURCE_INACCESSIBLE / SUPERSEDED | Không được dùng nguồn | Chọn revision hợp lệ | Không |
| MISSING_REQUIRED_INPUT | Thiếu đầu vào thiết kế | Yêu cầu làm rõ | Không |
| PROVIDER_RATE_LIMIT / TEMPORARY_UNAVAILABLE | AI hoặc search tạm lỗi | Backoff trong ngân sách | Tối đa 2 lần cho đọc |
| BUDGET_EXCEEDED | Hết hạn mức job | Dừng ở checkpoint; người dùng quyết định tiếp | Không |
| EXPORT_FAILED | Không ghi đủ file | Giữ result, xuất lại thành artifact mới | Có nếu chưa tạo final và đã kiểm tra |

## 7. IPC và service API

IPC dùng request/response có correlation, handshake capability và version. Payload giới hạn đề xuất 4 MiB; dữ liệu lớn truyền qua artifact_ref với ACL thay vì nhồi toàn model. Heartbeat đề xuất 5 giây, đánh dấu disconnected sau 3 lần mất; không dùng heartbeat làm bằng chứng Transaction đã/ chưa commit.

API control plane riêng cho approval: tạo preview, user review, approve/reject, revoke. Endpoint approval không được công bố như tool mà model có thể tự gọi. Server ghi approver từ identity, ràng buộc plan_hash và policy_version.

Thời hạn default: đọc 30 giây, tính/kiểm tra 120 giây, ingestion/geometry job dài trả job_id; các giá trị là cấu hình đề xuất được benchmark. Timeout không chứng minh ghi đã thất bại.

Skill Studio có control plane riêng cho tạo draft, submit review, chạy regression, approve/reject, publish, supersede và revoke theo file 16. Mọi request giữ identity, project/scope, expected revision/content_hash và audit; không công bố approval/publish hay đăng ký tool như tool để AI tự gọi. Đây không phải bổ sung tool thực thi mã tự do vào TOOL-01–28.

## 8. MCP Facade

- G3 ban đầu công bố TOOL-01/03/05/08/10/12/13; nhóm ghi chỉ mở sau phép thử quyền và preview.
- readOnlyHint/destructiveHint và mô tả tool hỗ trợ host hiểu tác động; chúng không thay thế enforcement.
- Resources cung cấp config đã cho phép, job result và citations theo URI có quyền; không công bố toàn bộ filesystem.
- Prompts cung cấp mẫu “Kiểm tra thông tin mô hình”, “Tra cứu phương pháp”; không được chứa quyền đặc biệt.
- Input/output schema có version, được kiểm tra ở server. structuredContent chứa kết quả máy đọc; text là tóm tắt. Tool error được ánh xạ rõ với isError; lỗi xác thực HTTP xảy ra ở lớp giao thức phù hợp. [S10–S11](15_Nguon_tham_khao.md)
- Mỗi host được kiểm thử tương thích riêng: discovery, call, cancellation, error, source access. Không ghi cam kết “mọi MCP host đều tương thích”.

## 9. Deliverable và nghiệm thu

T-011: catalog+schemas+version policy. T-019: lỗi thống nhất và không rò dữ liệu. T-030: adapter MCP+ma trận host. AT-037, AT-038, AT-039 phải chứng minh đường UI trực tiếp và đường MCP trả cùng kết quả nghiệp vụ khi cùng input/version.

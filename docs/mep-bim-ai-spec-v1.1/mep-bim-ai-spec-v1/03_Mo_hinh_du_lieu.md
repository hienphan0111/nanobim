# 03 — Mô hình dữ liệu, phiên bản và nguồn gốc

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> Điều hướng: [Mục lục](00_README.md) · [Kiến trúc](02_Kien_truc_va_quyet_dinh.md) · [Hợp đồng công cụ](05_Tool_API_MCP.md)

## 1. Quy ước bắt buộc

Yêu cầu: REQ-004 đến REQ-010, REQ-013, REQ-014, REQ-025, REQ-070.

- Khóa nghiệp vụ dùng UUID bất biến; mã hiển thị có thể đổi, không dùng làm khóa liên kết.
- Mọi bản ghi thuộc tổ chức có tenant_id. Dữ liệu dự án có project_id. Các khóa ngoại kiểm tra tenant/project cùng phạm vi.
- Thời gian lưu UTC ISO 8601; UI mặc định Asia/Ho_Chi_Minh. Số lưu độc lập locale; định dạng tiếng Việt chỉ ở UI/export.
- null nghĩa chưa có/không biết; 0 là giá trị số hợp lệ; không đổi null thành 0. Phân biệt NOT_APPLICABLE, MISSING và NOT_EVALUATED.
- Giá trị đo gồm value, quantity_kind, unit, precision, origin_status và source_ref. Không truyền số không có đơn vị khi cần đại lượng vật lý.
- Snapshot, revision, rule package, calc method và preview đã xuất bản là bất biến. Sửa tạo bản mới.
- File gốc giữ hash SHA-256; hash xác nhận nội dung, không chứng minh quyền sở hữu hoặc chất lượng.

## 2. Quan hệ cốt lõi

```mermaid
flowchart TB
    T["Tenant"] --> P["Project"]
    P --> B["ProjectBasisVersion"]
    P --> M["ModelBinding"]
    P --> D["SourceRevision"]
    M --> S["ModelSnapshot"]
    S --> E["ElementSnapshot"]
    E --> V["ParameterValue"]
    E --> O["SourceMapping"]
    D --> O
    B --> C["CalculationRun"]
    S --> J["Job"]
    J --> H["ChangeSet và Approval"]
    J --> I["Issue và Artifact"]
```

## 3. Danh mục thực thể

| Thực thể | Trường chính | Bất biến và ràng buộc |
|---|---|---|
| Tenant | tenant_id, name, status, policy_version | Không lấy tenant_id từ câu nói của user; lấy từ identity đã xác thực |
| UserMembership | user_id, tenant_id, project_id?, role, validity | Có hiệu lực và phạm vi; role công ty không tự mở mọi project |
| Project | project_id, code, title, mode, stage, timezone | mode là DESIGN hoặc MODEL_FROM_DESIGN; đổi mode tạo quyết định có audit |
| ProjectBasisVersion | basis_id, version, status, source_revisions, assumptions, approvals | APPROVED bất biến; thay nguồn tạo version mới; dùng cả ngày áp dụng và ngày kiểm tra |
| ProjectConfigVersion | version, parameter_maps, naming_rules, qto_profiles, feature_flags | Cấu hình effective phải ghi rõ nguồn mặc định và phần ghi đè |
| SourceAsset | asset_id, owner, kind, original_name, rights_status | Không suy quyền dùng thương mại từ việc tải lên |
| SourceRevision | revision_id, asset_id, hash, supersedes, imported_at, review_status | Một revision thuộc đúng một asset; giữ file gốc |
| CitationAnchor | anchor_id, revision_id, page, clause, bbox, t_start, t_end, sheet_cell, cad_handle | Tối thiểu một vị trí hợp lệ theo loại tài liệu; mốc thời gian không âm |
| ModelBinding | model_uid, lineage_id, project_id, revit_version, source_identity | Không coi đường dẫn file là định danh duy nhất |
| DocumentSession | session_id, model_uid, process_id, opened_at, epoch, closed_at | Đóng/mở tạo session mới; epoch chỉ có nghĩa trong session |
| ModelSnapshot | snapshot_id, binding, session, epoch, scope, captured_at, completeness | completeness=COMPLETE mới dùng cho tổng toàn scope |
| ElementSnapshot | element_ref, occurrence_ref, category, family, type, level, phase, values | Tham chiếu host/link rõ ràng; không dùng ElementId đơn lẻ qua tài liệu |
| ParameterDefinition | parameter_key, guid/builtin_id, storage_type, quantity_kind, binding | Unique GUID hoặc built-in identity; tên chỉ dùng trình bày |
| ParameterValue | element_ref, parameter_key, raw_value, display_value, unit, is_read_only | raw_value và type phải tương thích; ghi instance không được sửa type |
| DomainSpace | space_uid, geometry_ref, function, level, area, height, source_state | Phân biệt đo từ hình học, nhập tay và suy luận |
| DomainEquipment | equipment_uid, classification, design_values, family_ref, system_uid | Thông số thiết kế có provenance và calculation_run khi phù hợp |
| DomainSegment | segment_uid, start/end, size, slope, material, system_uid, connector_refs | Độ dốc và cao độ có quy ước; kết nối không suy từ giao cắt 2D |
| FamilyRevision | family_id, revision, file_hash, category, hosting, connector_spec, QA_status | Chỉ APPROVED được dùng tự động; revision đích phải tương thích Revit |
| RulePackage | package_id, semantic_version, scope, applicability, review_status | Bản duyệt bất biến; không tự sửa từ phản hồi |
| SkillVersion | skill_id, version, content_hash, state, procedure_refs, rule_method_refs, tool_refs, regression_ref, approvals | Submit tạo revision bất biến; PUBLISHED chỉ khi review/test cùng hash và tool capabilities hợp lệ; quyền/scope/nguồn giữ theo file 16 |
| CalculationRun | run_id, method_version, inputs, assumptions, outputs, status, dependencies | Không APPROVED nếu còn missing input bắt buộc hoặc dependency stale |
| SourceMapping | source_revision, source_object_key, target_element_ref, transform_version, status | Giữ quan hệ nhiều–nhiều khi tuyến bị chia đoạn; không buộc một block = một element mọi lúc |
| Job | job_id, operation_id, workflow_version, actor, state, correlation_id, dependencies | State chuyển qua luật cho phép; lưu kết quả cuối và lý do |
| ChangeSet | change_set_id, plan_hash, scope_hash, base_epoch, changes, metadata_effects | Payload bất biến; sửa một ô tạo hash và preview mới |
| ApprovalRecord | approval_id, approver, plan_hash, policy_version, expiry, consumed_at | Không tái dùng với plan khác, model khác hoặc quyền đã hết |
| OperationReceipt | operation_id, plan_hash, model_uid, after_digest | Metadata nhỏ trong Revit, cùng Transaction với thay đổi |
| Issue | issue_id, rule_id, occurrence_refs, severity, state, assignee, evidence | Có lịch sử; không overwrite bằng một lần quét mới |
| Artifact | artifact_id, mime, path/ref, hash, inputs, generated_at, status | DRAFT/APPROVED/SUPERSEDED; xuất thành công không đồng nghĩa phát hành |
| AuditEvent | event_id, actor, action, entity_ref, outcome, timestamp, correlation_id | Append-only ở ứng dụng; quyền hệ điều hành vẫn là ranh giới của bản local |

## 4. Định danh Revit và model liên kết

### 4.1. Đăng ký model

G1 yêu cầu model được lưu và đăng ký vào project trước khi cho ghi. Lệnh đăng ký hiển thị rõ sẽ tạo metadata ứng dụng chứa model_uid. Model chưa lưu vẫn được đọc thử nhưng preview ghi bị chặn. Save As/copy/detach được coi là nguy cơ tách nhánh: yêu cầu xác nhận giữ lineage và tạo binding phù hợp; không chỉ tin GUID bị copy theo file.

Một lệnh ghi phải gắn đồng thời model_uid, source_identity nếu có, session_id, process_id và adapter context. Document đang active phải là tài liệu đã chốt. Nếu active document đổi thì báo DOC_NOT_ACTIVE, không ghi vào tài liệu mới.

### 4.2. Tham chiếu phần tử

- Host: model_uid + Revit UniqueId; ElementId chỉ là cache nội phiên.
- Link: host_model_uid + đường dẫn các link instance UniqueId + linked_model_identity + linked_element_unique_id.
- Hai instance của cùng RVT link là hai occurrence khác nhau khi thống kê theo vị trí lắp đặt.
- QTO theo thư viện/model nguồn có thể gộp occurrence nhưng phải là profile riêng. Không ngầm gộp theo UniqueId của linked element.
- Link unloaded không được tính là không có phần tử. Kết quả phải đánh dấu incomplete nếu profile cần link đó.

## 5. Đơn vị và hình học

| Đại lượng | Đơn vị chuẩn trao đổi đề xuất | Quy tắc |
|---|---|---|
| Chiều dài / tọa độ | m | Adapter dùng UnitUtils; UI có thể mm |
| Diện tích / thể tích | m² / m³ | Không chuyển đổi như chiều dài |
| Lưu lượng | m³/s | Có thể hiển thị L/s hoặc m³/h; lưu đơn vị nguồn |
| Công suất | W | Hiển thị kW qua chuyển đổi |
| Áp suất | Pa | Bảng tính dùng đơn vị khác phải khai báo |
| Góc | rad | Hiển thị độ nếu cần; không trộn |
| Độ dốc | tỷ số không thứ nguyên | 1%, 0,01, 1:100 phải chuẩn hóa có xác nhận ngữ nghĩa |
| Số lượng | integer | Không có tolerance số học; phải khớp đúng |

Không làm tròn giá trị trung gian để hiển thị rồi dùng giá trị đó tính tiếp. Lưu đủ độ chính xác và dùng tolerance theo phương pháp được duyệt. Locale không thay đổi ý nghĩa 1.250 và 1,250 khi import; file không khai báo quy ước phải yêu cầu người dùng chọn.

Transform gồm ma trận 4×4, đơn vị nguồn/đích, phép xoay, hệ tọa độ, control points và residual. Scale không đều hoặc mirror không được parser/placement hỗ trợ thì từ chối có lý do. Danh sách khả năng phải khai báo cụ thể.

## 6. Provenance cho từng giá trị

origin_status nhận một trong: EXTRACTED, MEASURED, USER_ENTERED, INFERRED, CALCULATED. review_status riêng: DRAFT, REVIEW_REQUIRED, APPROVED, REJECTED, SUPERSEDED. INFERRED đã được người duyệt không đổi thành EXTRACTED; vẫn giữ nguồn gốc ban đầu.

Ví dụ: cao độ thiết bị 2,8 m do kỹ sư nhập từ quyết định thiết kế, không có trong CAD. Giá trị lưu USER_ENTERED, người nhập, decision_ref; không tạo citation giả trỏ vào CAD.

## 7. Phiên bản, ghi đè và làm stale

Thứ tự cấu hình: baseline sản phẩm → tổ chức → dự án → giá trị của nhiệm vụ được cho phép. Trường bị khóa ở project không được task ghi đè. UI xem được effective value và nguồn ghi đè.

Dependency graph phải theo dõi: source revision → extracted facts → approved assumptions/basis → calc run → equipment selection → model mapping → QTO/report. Khi upstream đổi, downstream chuyển STALE, không tự xóa hoặc thay kết quả đã duyệt. Công cụ xuất bản final chặn dependency stale; xuất draft cho phép nhưng in trạng thái.

SkillVersion và các ProcedureCard/Rule/Method revision tham chiếu nằm trong dependency graph. Sửa workflow, tool schema/version, nguồn hoặc test expected tạo revision mới và yêu cầu review/regression lại. Job pin SkillVersion và tool versions; publish mới không đổi job đang chạy. Thu hồi nguồn/quyền/capability chặn lần dùng tiếp theo theo file 16, không ghi đè lịch sử.

## 8. Chính sách lưu giữ đề xuất

Các mốc là đề xuất để chốt tại G0/G6, không phải nghĩa vụ pháp lý:

- Raw project files và approved calculation: theo chính sách dự án, không tự xóa ở pilot.
- Job logs kỹ thuật: 90 ngày mặc định; AuditEvent: 365 ngày khi thương mại, khách hàng có thể yêu cầu khác.
- Preview chưa duyệt: hết khả năng thực thi sau 10 phút; bản lịch sử có thể lưu theo chính sách.
- Search index: dựng lại từ phiên bản được phép; thu hồi quyền phải loại khỏi kết quả ngay ở policy layer trước khi index cập nhật.
- Xóa dữ liệu phải bao phủ file, database, cache, index, bản dẫn xuất và lịch backup theo lịch hết hạn đã công bố.

## 9. Migration và kiểm tra dữ liệu

Mỗi schema migration có version, bản backup, thao tác kiểm tra và quy trình phục hồi. Không downgrade DB tự động nếu mất dữ liệu. Các kiểm tra bắt buộc: khóa ngoại, phạm vi tenant, uniqueness receipt, orphan citation, revision hash, đơn vị thiếu, trạng thái trái luật. AT-007, AT-009, AT-060, AT-063 và AT-070 xác nhận các ràng buộc quan trọng.

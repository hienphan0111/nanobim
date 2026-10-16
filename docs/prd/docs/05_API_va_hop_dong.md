> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 05 — API, events và hợp đồng tích hợp

## Boundary và version

REST `/v2` quản lý shared resources; local worker có typed command boundary riêng và MCP façade. Tất cả lệnh đi vào use case chung. `contracts/openapi.yaml` là executable baseline cho vertical slices cốt lõi; `operation-catalog.csv` liệt kê các operation mở rộng cần hoàn thiện contract trước task implementation. Không coi endpoint trong catalog là đã có service chạy.

Payload dùng camelCase, enum UPPER_SNAKE_CASE, date ISO-8601, UUID thật trong production. Contract examples dùng UUID synthetic. Unknown enum/major bị từ chối. Additive optional field được chấp nhận nếu schema version tương thích; không làm yếu `additionalProperties:false` của payload ghi mà không tăng version.

## Quy tắc HTTP

| Tình huống | Hành vi bắt buộc |
|---|---|
| Authentication | Bearer session/OIDC; issuer/audience/expiry và membership kiểm tại API; không truyền provider key tới renderer/client |
| Tenant | Suy ra từ principal; projectId/resourceId phải cùng tenant, kể cả signed URL và search |
| Create/command | `Idempotency-Key` UUID; lưu key+actor+operation+requestHash+result; cùng key khác payload = 409 |
| Update/transition | `If-Match` required; thiếu 428, cũ 409; reload/diff và user quyết định, không auto overwrite |
| Asynchronous | 202 + jobId + Location; accepted không đồng nghĩa success; poll hoặc SSE job events |
| Pagination | cursor opaque, limit 1–100 mặc định 50; filterHash/caller/snapshot bound; invalid cursor 422 |
| Errors | `{code,message,correlationId,retryable,fieldErrors?,details?}`; details không lộ resource trái quyền |
| Missing / forbidden | 401 unauthenticated; 403 capability denied; 404 che resource ngoài phạm vi theo policy |
| Validation / state | 422 domain/shape; 409 revision/context conflict; 429 quota; 503 dependency unavailable |
| Trace | Client correlationId được validate/replace; backend tạo operationId và causationId cho chain |
| Cache | ETag cho đọc; no-store cho secrets/credential material; private scoped caches theo identity |

Idempotency retention đề xuất tối thiểu 7 ngày cho shared commands; metadata operation/receipt ghi Revit theo retention dự án. Client chỉ tự retry read theo backoff có jitter; mutation timeout hỏi operation status bằng cùng key. Không đổi key để “thử lại” một commit chưa rõ.

## Hợp đồng use case trọng yếu

| Operation | Input cần pin | Output / invariant |
|---|---|---|
| CreateIssue | projectId, sourceRef, title, severity, assignee, dueDate?, viewpoint? | Issue revision=1; audit/outbox cùng transaction; review source phải có ảnh READY |
| TransitionIssue | issueId, expected revision, action, note, evidence | Kiểm state + role + actor khác assignee khi verify; trả state/revision mới |
| RegisterDocument | asset revision, code, kind, discipline, owner | Unique code policy; byte revision bất biến; parser manifest có page count |
| StartCheck | source snapshot/revision, scopeHash, ruleset version | Job; inputs immutable; partial/unsupported coverage không là pass |
| CaptureViewpoint | session, document key, epoch, view target | Ảnh hash + target cùng epoch; đổi context trả 409 |
| FocusViewpoint | viewpointId, expected context, reconciliation decision? | Applied ACK gồm actual document/view/viewport và warnings; không ghi model |
| Calculate | worksheet revision, methodVersion, basisVersion | Immutable run + input/output hashes và warnings; LLM không tính thay engine |
| PreviewChange | run/candidate refs, mapping, policy, current snapshot | ChangeSet hash, diff, exclusions, limits, expiry; chưa mutate |
| ApproveChange | planHash, scopeHash, policyHash, reviewer | Approval bound actor/session/epoch/expiry; không phải skill publication approval |
| ExecuteChange | operationId, changeSetId, approvalId | Job/operation; applied receipt xác nhận commit, postconditions và savedState riêng |

Capability yêu cầu cho từng operation (tên theo bảng canonical chương02):

| Operation | Capability |
|---|---|
| CreateIssue; TransitionIssue TRIAGE/REASSIGN; sửa severity/dueDate/title | `issue.manage` |
| TransitionIssue START/SUBMIT | `member.write` và là assignee |
| TransitionIssue VERIFY_CLOSE/REOPEN | `issue.verify`, actor khác assignee |
| RegisterDocument, upload, comment, worksheet, Calculate, PreviewChange | `member.write` |
| Duyệt tài liệu áp dụng/basis/method | `technical.approve` |
| StartCheck, CaptureViewpoint, FocusViewpoint, snapshot | `model.read` (scope device + project) |
| ApproveChange | `model.approve`, khác người lập ChangeSet |
| ExecuteChange | `model.execute` + approval token hợp lệ (chương22) |
| create/update/archive Project, manageMembers, publishProjectConfig | `project.manage` |
| Skill publish/revoke | `skill.publish` |
| enrollDevice/rotateDeviceCredential (máy của mình), revokeDevice người khác | user đã xác thực / `org.admin` |

## Event envelope và delivery

`eventId, type, schemaVersion, aggregateId, aggregateRevision, projectId, occurredAt, correlationId, causationId, payload`. Event được append cùng DB transaction hoặc từ adapter journal. Consumer unique `eventId`; ordering theo aggregateRevision, không giả định global order. SSE có `id` để reconnect bằng Last-Event-ID, heartbeat và bounded replay. Cursor hết hạn → 410 → query snapshot mới rồi subscribe, không âm thầm mất notification.

Các event baseline: `issue.created`, `issue.assigned`, `issue.transitioned`, `source.ready`, `source.revoked`, `job.progressed`, `job.completed`, `model.context.changed`, `operation.reconciled`, `dependency.stale`. Payload event chứa IDs và minimal metadata; người nhận phải query lại có ACL, không nhét tài liệu bí mật vào broadcast.

## Contract development

Consumer fixtures được chốt trước service implementation. CI kiểm OpenAPI/schema breaking changes, generated clients và negative payloads. Các cross-field rules (source thuộc project, assignee còn active, hash đúng, target còn tồn tại) là domain validation, không thể chỉ dựa JSON Schema. Error code là contract ổn định; message hiển thị lấy từ message catalog theo code (vi mặc định, en optional), không dịch chuỗi tự do. API/migration breaking change cần ADR và compatibility window tối thiểu một release đã thống nhất ở P0.

## Contract readiness (số liệu v2.2)

Catalog69 operation IDs có phase và boundary rõ.47 operation P1–P3 đều SCHEMA_BASELINE trước gateP0; local-openapi.yaml mô tả handshake/context/snapshot/capture/focus, còn listModels/bindModel là cùng DTO cho local registry P1 và shared syncP2. Generic getJob/cancelJob ởP2 để upload/quarantine có status từ giai đoạn này.46 shared operation definitions và8 local definitions có2 aliases dùng chung ID, tương ứng52 schema-baseline operation IDs duy nhất.17 operation giai đoạn sau còn DESIGN_CATALOG_ONLY, phải khóa schema trong taskC trước implement.

Tải openapi.bundled.yaml hoặc local-openapi.bundled.yaml để dùng độc lập: mọi $ref trỏ components nội bộ. mcp-tools.bundled.json đã inline input/output schemas. contracts-complete.zip hiện chứa85 schema files cùng ví dụ và bản external-ref. Bản HTML nhúng cả bundled files và ZIP này, không cần lấy schemas từ thư mục thất lạc. Mọi bản external-ref chỉ dùng sau giải nén đủ thư mục.

SSE trả event-envelope trong data frame, Last-Event-ID/replay cursor, duplicate delivery và expiry410. ACK notification là read-receipt theo user/event, idempotent bằng key; không yêu cầu ETag của issue. Existing versioned resource mutations vẫn bắt buộc If-Match. Signed URL đã cấp có thể còn hiệu lực tớiTTL; muốn revoke bytes tức thời phải proxy download qua authorization gateway.

## Desktop bridge và API version v2.2
Desktop renderer gọi generated BackendPort qua preload/main; main giữ token và làm HTTPS request theo allowlist, không cung cấp arbitrary URL/header proxy. Native desktop methods và 54 API binding variants có registry tại contracts/desktop-bridge.json; schemas envelope/result/event nằm cùng thư mục schemas. Local projection OpenAPI tiếp tục phục vụ DTO/dev façade, production main→agent dùng named pipe.
Spec2.2, REST /v2 và wire contract2.1 là các version độc lập. Bảng version duy nhất:

| Tên | Giá trị | Ở đâu |
|---|---|---|
| specVersion | 2.2 | manifest.json, header mỗi chương |
| REST API | `/v2` | openapi.yaml |
| Revit wire contract | `contractVersion: 2.1` | context-result, DTO add-in; chính là “bridge v2” của chương06 |
| UI MCP bridge v1 | prototype | chỉ compatibility, không có contractVersion |
| desktopBridgeVersion | 1 | desktop-bridge.json, envelope desktop-command |
| MCP protocol profile | 2025-11-25 | mcp-tools.json |
| Receipt schema | MachBimOperationReceiptV1 | operation-receipt-v1.json |
| Release manifest | revitWireVersion 2.1 + bridgeVersion 1 | desktop-release-manifest.json |
 Desktop bridgeVersion=1 mới, không silent upgrade Revit handshake. Các contracts mới không mở capability trước phase gate. Future W1 endpoint thiết bị/relay phải chốt schema trong task C, không giả nhận catalog cũ đã bao phủ browser relay.

Desktop bridge bổ sung 7 schemas và 7 examples; tổng85 schemas/84 examples, 62 methods (54 API bindings +8 native methods). Registry availability vẫn theo phase/feature flags; không đồng nghĩa mọi method đã implement.

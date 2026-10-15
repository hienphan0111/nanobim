> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.

# 23 — Backend Python, jobs và mở rộng web sau desktop

![Delivery của job và dữ liệu](../diagrams/10-backend-jobs.svg)

## Modular monolith và repository

FastAPI là HTTP boundary; Python application/domain packages thực hiện use cases. PostgreSQL là source of truth cho project/membership/issue/document/job/audit; object store lưu bytes immutable. SQLAlchemy/Alembic là lựa chọn implementation đề xuất phải pin ở P0; JSON Schemas/OpenAPI trong gói là authority của wire contract, không để generated Pydantic schema tự thay nghĩa.

Các module: identity/projects, documents/assets, issues/notifications, model snapshots/runs, calculations, knowledge/tools/skills, audit/settings. API và Python worker dùng chung application/domain packages, chạy process riêng. Không làm microservice cho mỗi module. Thiết lập dev/test compose server-side; desktop máy người dùng chỉ cần app+agent+add-in, không Docker/PostgreSQL/Python dev installation.

P1 dựng health, config, migrations, typed clients và contract integration trong dev environment. P2 mới bật shared identity/projects/docs/issues cho nhiều người qua desktop. Không đổi local registry P1 thành source of truth shared sau P2; cần reconcile IDs/bindings và quyền, không last-write-wins.

Quy trình reconcile local → shared (task C gắn R2-PROJECT-06 và R2-REVIT-03, fixture F-SYNC-RECONCILE): (1) agent export registry local gồm project, model binding, snapshot metadata và draft kèm hash; (2) dry-run so khớp theo stable identity: project theo code + tenant, model theo document key/UniqueId lineage, không theo tên hay path; (3) báo cáo ba nhóm MATCHED/NEW/CONFLICT; NEW chỉ tạo trên server khi user có `project.manage`, CONFLICT do user quyết định từng mục, không auto merge; (4) sau commit, ID local giữ làm `legacyLocalId` để truy vết và bản local chuyển read-only; (5) lỗi giữa chừng không xóa local, chạy lại idempotent theo hash.

## Durable job execution

Job request ghi job row + outbox trong một PostgreSQL transaction. API trả 202/jobId khi durable acceptance hoàn tất. Python runner claim job bằng lease transaction, dùng leaseOwner/leaseUntil/attempt/fencingToken; heartbeat gia hạn lease. State transition/result commit chỉ thành công với fencing token hiện hành. Kết quả ghi staging object theo job/attempt, DB publish đúng token; object mồ côi cleanup theo retention.

Lease hết hạn: scheduler phân loại retryable. Read/parse/index tasks idempotent được retry bounded với backoff. Revit mutation và external side effects không auto replay từ job lease: chuyển reconciliation theo operationId/receipt và source policy. Celery/Redis/RabbitMQ chưa là dependency baseline; thêm broker phải giữ durable identity/semantics trên, không thay bằng fire-and-forget.

Cancel là request; worker kiểm checkpoint, không chặt transaction đang commit. Timeout HTTP/desktop chỉ mất chờ, không hủy job. Crash sau kết quả publish trước event ACK không nhân đôi report/notification. Internal worker-lease schema không lộ lease tokens qua getJob public.

Ánh xạ Job state (chương09) ↔ Operation state (chương06) cho ExecuteChange; UI hiển thị cả hai, không gộp:

| Job state | Operation state cho phép | Ghi chú |
|---|---|---|
| QUEUED | INTENT đã ghi journal | Chưa có side effect |
| RUNNING | INTENT, đang trong Transaction hoặc chờ ExternalEvent | Cancel chỉ nhận ở checkpoint |
| SUCCEEDED | COMMITTED_VERIFIED | Receipt và postconditions khớp |
| PARTIAL | Lô COMMITTED_VERIFIED xen REJECTED/FAILED_ROLLED_BACK | Liệt kê từng batch |
| FAILED | REJECTED, FAILED_ROLLED_BACK | Không còn side effect |
| FAILED (cần reconcile) | UNKNOWN, RECONCILIATION_REQUIRED | Job terminal nhưng operation chưa kết luận; không gộp thành FAILED chung (chương17) |
| CANCEL_REQUESTED / CANCELLED | REJECTED trước transaction, hoặc checkpoint giữa lô | Không abort khi đang commit |
| Sau terminal | REVERTED_BY_USER, RECOVERED_RECEIPT | Cập nhật operation qua `operation.reconciled`, job không đổi |

SSE từ API có replay cursor và auth theo user/project. Main process nhận stream và chỉ relay tới đúng renderer session. Job nặng không đặt trong FastAPI BackgroundTasks để bảo đảm sống qua request/process restart. Uploads/quarantine P2 đã dùng jobs; AI P4 và calculation P5 dùng lại cùng runner.

## Authority và tính toán

Python giữ canonical issue transitions, permissions, calculation engine, rule/QTO logic và source provenance. UI chỉ preview/validate trải nghiệm, kết quả chính thức là immutable server run. C# add-in kiểm lại execution preconditions/model truth/approval, không quyết định method chuẩn thay SME.

Engine không phụ thuộc FastAPI/ORM/UI/LLM. Pin methodVersion, units, rounding, basisVersion, source snapshot hash; 20 golden+10 edge độc lập mỗi method phát hành. TS/C# không viết lại công thức để kết quả có hai nguồn sự thật. Nếu sau này cần offline Python sidecar, phải có ADR và parity fixture; chưa bundle Python server cục bộ chỉ để giữ cùng ngôn ngữ.

## Offline và đồng bộ

SQLite chỉ thuộc agent, namespace theo user/tenant/project, encrypted secret refs theo OS. Renderer gọi agent để lưu draft có ACK; chưa ACK thì vẫn dirty. Draft có localDraftId, baseRevision, payloadHash; reconnect reauth rồi gửi idempotent. Conflict yêu cầu diff, không tự override.

Offline cho cache được policy cho phép và draft. Assignment/approval/publish/execute cần authority online; capture/focus chỉ khi local session hợp lệ và quyền/cache TTL cho phép. Không có quyền hiện hành thì blocked. Không báo notification đã giao khi outbox còn pending. Logout ngăn tác vụ mới, credential revoke không rollback giao dịch Revit đã commit.

## Triển khai và vận hành

Một backend environment dùng API process, Python job worker, PostgreSQL và object store. Migrations chạy một lần trước rollout, không mỗi Uvicorn worker. Build/release gồm code pin, config schema, secrets refs, DB expand/contract, backup/restore và audit. RPO/RTO do DEC2-10 phê duyệt. Scale API/worker độc lập sau khi có metrics queue age, CPU, RAM, p95/error và DB locks.

Không chia sẻ mutable process memory giữa API replicas. Login/ACL/refresh/revoke phải có integration evidence; dùng cache có TTL/version và kiểm lại trước effect. Job cancellation, stalled leases và retry exhaustion phải hiển thị ở diagnostics; không dùng thông báo 'connected' thay cho health từng thành phần.

## W1 — web Next.js/TypeScript, deferred

W1 là giai đoạn sau desktop/backend/Revit, không phải cam kết thời gian. Bắt đầu sau P7 gate của desktop release scope được PO chọn; không buộc chờ E1. ReleaseScope có thể chỉ P2/P3 nhưng vẫn phải đạt checklist hardening P7 tương ứng. W1 dependencies không quay ngược vào P0–P7.

Next.js shell dùng shared React UI/features và TS API client. Routing, server/client boundaries, SSR nếu cần, browser auth và file access là adapter riêng. Shared packages không import next/* hoặc electron. Server Actions nếu dùng chỉ orchestration/presentation; FastAPI vẫn là business authority, không copy issue policy/engine vào Next.js.

Web auth dùng browser-appropriate OIDC/BFF session và CSRF controls đã thiết kế trong W1; không dùng refresh token của desktop. Web focus/capture cần user/device pairing và outbound relay do agent thiết lập với API. Command gắn user/device/project/session, expiry, nonce/correlation và scope; đổi assignee không tự cấp quyền điều khiển máy người khác. W1 chưa đạt thì không quảng bá browser-to-Revit.

W1 có riêng two-tenant authorization, reconnect, revoke, agent offline, wrong-device/session và stale target tests. Full web UX không được tính là đã triển khai vì desktop React packages đã tồn tại.

## Dispatch Revit ở P5 và relay web về sau

P5 desktop dùng main/agent đã xác thực để gửi ChangeSet/approval token tới add-in; worker Python không gọi Revit API. Đường đi và claims của approval token đã chốt ở chương22 (DEC2-19); task C P5 khóa schema token và cách cập nhật trạng thái job/receipt trên shared backend, thử mất kết nối trước/sau commit, và reconcile theo intent đã lưu. Executor kiểm tra lại quyền/epoch/hash/expiry dù UI đang mở. Device relay dành cho trình duyệt thuộc W1, không phải dependency của đường desktop P5.

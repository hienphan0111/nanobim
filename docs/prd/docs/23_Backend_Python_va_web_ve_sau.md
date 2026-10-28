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

## Contract backend còn thiếu cho desktop client (19/10/2026)

Desktop client đã implement mọi phần không phụ thuộc backend. Các mục dưới đây là việc backend phải khóa trước hoặc trong task C tương ứng; tên operation/field là đề xuất của client, backend được đổi tên nhưng phải khóa trong contract trước khi implement. Mỗi thay đổi contract cập nhật cùng lúc `openapi.yaml`, `operation-catalog.csv`, schema, example, bundle, bridge method (nếu renderer gọi), `counts.json`, sinh lại TS/Python/C# và chạy `validation/validate_package.py`.

| ID | Thiếu | Client bị chặn | Backend phải làm | Đạt khi |
|---|---|---|---|---|
| BE-GAP-01 | Cách tìm `scopeId` cho scope USER/DEVICE/TENANT/PROJECT của `getSettings`/`saveSettings`/`testConnection` | Trang cài đặt, AI provider (DEC2-08) | **Đã chốt 2026-10-21:** `settingsScopeIds` `{user, tenant}` trong `entitlement-policy.json` (main chép sang `desktop-bootstrap.json`, chỉ khi `SIGNED_IN`) và `settingsScopeId` trong `project.json`; scope DEVICE chưa có id, giữ mở đến khi device enrollment; không thêm operation | Client gọi `/settings/{scopeId}` không cần đoán; scope sai/không có quyền trả 403/404 theo error map |
| BE-GAP-02 | Operation lưu và xoay API key provider thành `credentialRef` | Nhập API key cho `openai_compatible`, `anthropic`, `openai` | Thêm `putProviderCredential` (POST, Idempotency-Key): nhận key một lần, lưu vault backend, trả `credentialRef` opaque; key không bao giờ xuất hiện trong response, `values`, log, export | Sentinel test: key không có trong mọi response/log; `saveSettings` chỉ chấp nhận `credentialRef` hiện hành của tenant |
| BE-GAP-03 | Danh sách run và nghĩa của `job.resultRef` (hiện chỉ `string`) | Trang finding và QTO (`listQtoRows`, `exportQto` cần `runId`) | Thêm `listCheckRuns`, `listQtoRuns` (keyset, limit 1–100, mới nhất trước), hoặc quy định `resultRef` là `{kind, id}` có `kind` RUN | Từ một job SUCCEEDED, client lấy được `runId` mà không parse chuỗi |
| BE-GAP-04 | ETag cho từng reference: `reference-list.json`, `project-reference.json` không có `etag` | Nút duyệt/lưu trữ reference (`approveReference`, `archiveReference` yêu cầu If-Match) | Thêm `etag` vào mỗi item của list, hoặc thêm `getReference` trả success-frame `etag` (cùng quy ước #118) | Approve với etag từ list thành công; etag cũ trả 409, thiếu trả 428 |
| BE-GAP-05 | Bridge method nối file handle của `assets.pick` với upload bytes | Upload tài liệu (`createUploadIntent`/`finalizeUpload` đã có) | **Đã chốt 2026-10-23:** thêm bridge method `assets.upload` (target `desktop`) payload `{projectId, handleId, purpose}` (`purpose` đúng enum của `upload-intent.json`), kết quả `{uploadId, sha256, sizeBytes}`; main tự đọc file, tính sha256/size, gọi `createUploadIntent` với Idempotency-Key mới rồi PUT bytes theo `requiredHeaders`; renderer không thấy path/URL ký sẵn, kết quả không có trường URL (PUT target `https`, hoặc `http` chỉ trên `localhost`/`127.0.0.1`). Đề xuất cũ `{fileHandle, uploadIntentId}` / `{uploadId, sha256, bytes}` bị thay vì renderer không có sha256. `shared.createUploadIntent` vẫn nằm trong HTTP contract nhưng renderer không được gọi. Lỗi typed: `UPLOAD_HANDLE_INVALID` 410, `UPLOAD_FILE_CHANGED` 409, `UPLOAD_REJECTED` (4xx backend, code gốc ở `details.backendCode`), `UPLOAD_TRANSPORT_FAILED` 502 retryable | Upload qua bridge rồi `finalizeUpload` khớp checksum; handle hết hạn/lạ trả `UPLOAD_HANDLE_INVALID` |
| BE-GAP-06 | Tổng số bản ghi: list không có `total`, không có operation đếm | Trang tổng quan dự án | Thêm `getProjectSummary` trả đếm issue theo status, finding mở, tài liệu, job đang chạy; đếm theo ACL hiện hành | Số đếm khớp list cùng filter cho cùng actor |
| BE-GAP-07 | `qto-row-list.json` thiếu `filterHash` | Export QTO FILTERED_ROWS (R2-QTO-02) | Server tính và trả `filterHash` trong list; `exportQto` từ chối hash không khớp | Client gửi lại `filterHash` nhận được; filter đổi thì export cũ bị từ chối |
| BE-GAP-08 | ETag của từng dự án và danh sách thành viên: không có `getProject`, `project.json`/`project-list.json` không có `etag`, không có `listMembers` | Sửa, lưu trữ, sao chép dự án và quản lý thành viên (`updateProject`, `archiveProject`, `cloneProject`, `manageMembers` yêu cầu If-Match) | Thêm `getProject` trả success-frame `etag` (hoặc `etag` trong mỗi item của `listProjects`), và `listMembers` (keyset, limit 1–100) | Sửa dự án với etag vừa đọc thành công; etag cũ trả 409, thiếu trả 428; client hiện được danh sách thành viên trước khi sửa |
| BE-GAP-09 | Không có operation đọc phiên bản config dự án và basis kèm ETag | UI publish config (`publishProjectConfig`) và duyệt basis (`approveBasis`) | **Đã chốt 2026-10-28:** `getConfigVersion` = `GET /projects/{projectId}/config-versions/current` (`project.read`, dùng được trên dự án đã lưu trữ) trả `config-version.json` nguyên trạng kèm header `ETag`; `listBasisVersions` = `GET /projects/{projectId}/basis-versions` (`project.read`, keyset `cursor`, `limit` 1–100 mặc định 50, `sequence` mới nhất trước) trả `basis-version-list.json` `{items, nextCursor}`, mỗi item có `etag`/`revision`. If-Match của `publishProjectConfig` là etag của `getConfigVersion` hoặc của lần publish trước, `baseVersionId` là `id` của bản đó; If-Match của `approveBasis` là etag của item `listBasisVersions` hoặc của phản hồi `createBasisVersion`, `revisionId` phải bằng `versionId` ở path; etag cũ trả 409, thiếu trả 428. Thay đổi chỉ thêm, không phá vỡ. | Client lấy được `versionId` và etag để publish/duyệt mà không đoán |
| BE-GAP-10 | `design-document.json` không có `documentRevisionId` hiện hành | Danh sách trang của tài liệu (`getDocumentPages` cần `revisionId`); trình xem PDF còn chờ DEC2-15 | Thêm `currentRevisionId` (uuid) vào `design-document.json` | Từ `getDocument` gọi được `getDocumentPages` cho bản hiện hành; revision cũ vẫn đọc được theo id |
| BE-GAP-11 | Body của `createDocumentRevision` không nêu tài liệu đích; mô tả đòi ETag nhưng không có tham số `If-Match` | Thêm bản sửa đổi (revision) cho tài liệu đã có | **Đã chốt 2026-10-23:** `document-revision-create.json` có thêm `documentId` (uuid, bắt buộc) và operation `createDocumentRevision` có header `If-Match` bắt buộc (ETag của tài liệu); path giữ nguyên. Thay đổi request phá vỡ, chấp nhận được vì operation chưa có implementation và chưa có caller | Thiếu `If-Match` trả 428, ETag cũ trả 409 kèm revision hiện hành; revision cũ được giữ lại |
| BE-GAP-12 | Không có operation đề xuất basis version (chỉ có `approveBasis`) | Đề xuất basis từ các source revision đã duyệt | **Đã chốt 2026-10-28:** `createBasisVersion` = `POST /projects/{projectId}/basis-versions` (`member.write`, Idempotency-Key bắt buộc, không có If-Match), body `basis-version-create.json` `{sourceRevisionIds, assumptions?, effectiveDate}`, trả 201 `basis-version.json` kèm `ETag`; project đã lưu trữ trả 409 `PROJECT_ARCHIVED`, source revision không phải APPROVED_ACTIVE của dự án trả 422. | Member tạo được basis IN_REVIEW và dùng etag trả về để duyệt qua `approveBasis` |

Contract chưa khóa đang chặn task client:

| Task client | Backend cần khóa | Hiện trạng 18/10/2026 |
|---|---|---|
| W2-WRITE-01-I (change-core) | `previewChange`, `getChange` | DESIGN_CATALOG_ONLY |
| W2-CAD-02-I (cad-core) | `startCadImport`, `approveTransform`, `reviewCandidates`, schema TransformVersion; DEC2-09 | DESIGN_CATALOG_ONLY, chưa có schema |
| W2-CORE-01-I (compatibility matrix) | W2-CORE-01-C: `expectedAdapterBuildHash`, `unsupportedReason` trong `desktop-release-manifest.json` | Chỉ có `artifacts[].revitMajor` |
| W2-QTO-02-I (QTO export scope) | BE-GAP-07 | Chưa có |
| W2-MODEL-06-I (stale/diff run) | W2-MODEL-06-C: `RunComparisonContext`, `staleReasons`, `RUN_SCOPE_INCOMPATIBLE` | Không schema nào có |
| W2-DESIGN-08-I (dependency graph) | W2-DESIGN-08-C: DTO dependency và trạng thái stale trong `calculation-run.json` | Chưa có |
| Device enroll/rotate/revoke trong main | Frame request/reply của agent pipe; enroll là bước nội bộ của main sau đăng nhập, `agentBuildHash` lấy từ agent đã xác thực peer (chương22) | Chưa khóa |

Quy ước client đã implement, backend phải giữ đúng:

- `If-Match` gửi nguyên chuỗi `etag` của success frame; client không dựng hay phân tích. Thiếu trả 428, cũ trả 409.
- Main sinh `Idempotency-Key` từ actor + `intentId`. Cùng key cùng body trả lại kết quả đầu tiên; cùng key khác body trả 409 `IDEMPOTENCY_CONFLICT`.
- Client chỉ dùng lại key khi mất phản hồi hoặc 5xx; mọi 4xx kết thúc intent.
- Bridge `timeoutMs` ≤ 60 000; việc dài hơn trả `jobId`. `assets.export` chưa có event kết quả nên client báo qua thông báo hệ điều hành; muốn đổi phải thêm event export vào contract.
- Key settings AI do client đề xuất: `provider.kind`, `provider.baseUrl`, `provider.model.default`, `provider.egress.projectDocuments`, `provider.budget.monthlyTokens`, `provider.budget.monthlyCostUsd`; không key nào là secret.
- Renderer không nhận `credential.token`, `licenseToken`, URL ký sẵn, đường dẫn đầy đủ hay `userId` trong danh sách thiết bị; backend không được dựa vào việc renderer gửi chúng.

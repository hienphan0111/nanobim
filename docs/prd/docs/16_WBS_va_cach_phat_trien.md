> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 16 — WBS, cấu trúc repository và giao việc

## Cách chia task

R2 giữ contract task C và verify task V; implementation đơn giản dùng I,9 hạng mục khó đã thay I bằng45 subtasks I01… có đầu ra, acceptance và dependency riêng. Có17 task SME-owned chuẩn bị oracle/goldens, được tính ngày công riêng;9 task P0 dành cho early API readiness và technical PoC. Xem `planning/task-migration.csv` để chuyển các ID I cũ sang task mới.

Mỗi C/V chỉ rõ contractName, errorCode và fixture scenario tại `work-contracts.json`, có acceptance theo behavior cụ thể. Owner và reviewer là hai cột riêng; khi giao người phải kiểm reviewerUserId khác implementerUserId, kể cả cùng role. W2-CORE-02-V owner TL+SME+QA; W2-SETTINGS-06-V owner PO+TL+SME. Named contracts ngoài OpenAPI là deliverable thiết kế của task C, không tuyên bố đã có tất cả schema implementation.

ROM là ngày công tổng cho một task, không nhân với số role ghép. Mọi high estimate≤5ngày là giới hạn lập kế hoạch, chưa phải thời gian thực đã đo. Technical spike phải xảy ra trước estimate chi tiết; nếu forecast vượt5ngày, tách thêm task trước khi cam kết sprint. Test plans là NOT_RUN; fixture IDs là kế hoạch phải tạo và ký hash.


| Vai trò | Trách nhiệm |
|---|---|
| PO | Scope, priority, workflow nghiệm thu, quyết định release |
| TL | Boundary/contracts/ADRs, integration và breaking change |
| FE | Shared UI/state/accessibility/deep links |
| BE | Shared API/ACL/jobs/versioning/outbox |
| REV | Windows/Revit adapter, identity, API queue/transactions |
| DATA | Deterministic engines, units, ingestion/geometry/QTO |
| AI | Retrieval/evaluation/provider/orchestration |
| SME | Đối chiếu phương pháp/tiêu chuẩn/ground truth; sign-off kỹ thuật |
| QA | Fixtures, test design, integration/recovery evidence |
| OPS | Packaging, deployment, restore/observability/pilot support |

SME là reviewer bắt buộc cho calculation/basis/rule quyết định kỹ thuật dù owner implement là DATA. Không gán người cụ thể khi user chưa chốt team.

## Repository đề xuất

| Path | Package / tests |
|---|---|
| apps/desktop/main, apps/desktop/preload | Electron lifecycle/bridge/auth/update; IPC negative tests |
| apps/desktop/renderer | React/Vite entry, router, desktop platform adapters |
| apps/web | RESERVED W1: Next.js entry; chưa implement ở P0–P7 |
| packages/ui, packages/features, packages/platform-ports | Shared React/TypeScript; không import electron/next/* |
| packages/api-client, contracts | Generated TS/Python/C# DTO; schema/consumer compatibility |
| services/api, packages/python/domain, packages/python/application | FastAPI boundary và Python use cases; domain tests không Revit |
| services/jobs, packages/python/calculation, knowledge, ingestion | Python workers/engines; lease/retry/oracle tests |
| src/LocalAgent, src/RevitAdapter.2025, src/RevitAdapter.2026 | C# process và exact-lane adapters; chỉ tạo lane đã PoC (2025), lane khác sau xác nhận DEC2-01 |
| tests/fixtures, tests/ui, tests/contracts, tests/revit | Hash/reset/expected, Electron flow, real Windows/Revit |
| deploy, runbooks, docs/adr | Backend migrations, installer/signing/feed/compatibility/restore |

Không generate toàn bộ repo từ spec này; bảng là thiết kế tổ chức code đề xuất. Electron Forge là pipeline cơ sở; maker/signing/CI/exact versions khóa ở P0.

## Definition of Ready / Done

Ready: có R2, scope không mơ hồ, dependencies đạt, schemas/errors quyết định, positive/negative fixtures, owner và estimate. Done: reviewed code + schema migration/client compatibility + tests có evidence + UX empty/error/stale/denied states + audit/metrics cần thiết + feature flag + docs updated. Acceptance thêm reviewer khác implementer và signed evidence cho Revit/SME khi applicable.

PR nhỏ một behavior hoặc một contract version; không trộn đổi schema phá vỡ với refactor lớn. PR description: vấn đề→behavior→boundary→validation/known limits. Integration branch chỉ giữ green build; adapters dùng fake đến khi live gate có evidence, UI phải gắn đúng DEMO/LIVE label.

## Ví dụ slice giao việc

`R2-ISSUE-07`: C định nghĩa If-Match, reassign reason và fixture hai requests cùng revision. I implement CAS update + outbox trong cùng transaction, conflict UI diff. V chạy race trên DB thật, kiểm chỉ một revision tăng và không trùng notification. Depend `R2-PROJECT-06` và lifecycle ISSUE-02; không coi unit test hàm transition là đủ cho race integration.

`R2-REVIT-07`: C contract target/current context/applied ACK và fixture wrong-doc. I implement ExternalEvent focus không mở arbitrary path. V trên Revit thật xác minh document/view/selection và missing target. Screenshot UI mock chỉ test menu behavior, không đóng task focus thật.

## Công việc mới v2.2
11 requirement DESKTOP/BACKEND/WEB bổ sung 35 task C/I/V (PoC implementation tách PDF/worksheet/Revit) và gate W1; giữ mọi ID task v2.1. 5 integration test INT2-23…27 kiểm IPC, lifecycle, Python leases, UI portability và signed coordinated release. Chỉ task W1 có deliveryScope=DEFERRED_WEB; E1 là OPTIONAL_EXTENSION. P0–P7 là DESKTOP_BACKEND_REVIT. Deferred không có nghĩa đã done, status vẫn NOT_STARTED/NOT_RUN.
Không triển khai 2 bộ UI desktop song song. Dùng cùng fixtures PDF/worksheet/Revit để nghiệm thu stack đã chọn; thiếu evidence thì capability gated, không tự đổi sang WPF/Flet.

> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 12 — Quản lý Tools, Skills và Skill Studio

## Catalog và readiness

ToolVersion: id, semantic version, content hash, owner, description, schema input/output, runtime adapter, capability, risk READ/NAVIGATE/WRITE, timeout, limits, tests và publication. ProjectToolBinding pin exact version, enabled flag, configHash. Readiness là computed report gồm runtime online, dependencies published, ACL, scope, secrets refs, compatibility, testHash và quotas; không lưu boolean “ready” vĩnh viễn.

Catalog list/search/filter theo module/risk/status/runtime; detail tabs thông tin, schemas, dependencies, tests, versions, usages, audit. “Test” chạy fixture sandbox profile, không gọi lệnh ghi production để thử. Upgrade dialog hiển thị breaking inputs/capability/dependency changes; chủ dự án đổi pin rõ ràng. Job đang chạy giữ pinned versions trừ revoke bắt buộc dừng tại checkpoint an toàn.

## Skill Studio bắt buộc trong P4

Editor form/workflow cho chuyên gia: mục đích, prerequisites, inputs, finite DAG steps, tool binding, conditions AST allowlist, outputs, failure/cancel branch, sources và tests. Chat assist đề xuất draft/diff, không tự publish. DAG validation phát hiện cycles, unreachable outputs, unknown variables, incompatible schemas, missing failure path và step budgets.

`GUIDE_ONLY` là hướng dẫn có citations, không thực thi. `EXECUTABLE` chỉ gồm reviewed registered tools; cần quyền và readiness mỗi step. Tool chưa tồn tại tạo ToolProposal (description/schema/acceptance/owner) trong backlog, không compile/load mã AI ngay trong ứng dụng.

Lifecycle: DRAFT → REVIEW_REQUIRED → APPROVED → PUBLISHED; reject quay draft revision mới; SUPERSEDED cho bản thay; REVOKED chặn invocation. Published content immutable; edit tạo version mới. Approval pin contentHash, dependency hashes, regression reportHash và reviewer. Test PASS của hash trước không duyệt hash sau. Skill approval không là quyền ghi model; publication không bật skill cho mọi project.

## Kiểm thử trước publish

Mỗi skill có success fixture, missing-input, tool-fail, ACL-denied, timeout/cancel, dependency-revoked và prompt-injection case; thêm boundary cases theo nghiệp vụ. Guide-only kiểm citation/steps và phân biệt inference. Executable kiểm structured output, trace step, idempotency và không vượt tool/risk allowlist. UI phải cho author chạy tests, xem diff expected/actual và blocker cụ thể.

V1.1 đã yêu cầu expert authoring; không được rút scope thành chỉ catalog cards. Acceptance P4 phải demo một curator tạo procedure→skill draft→test fail→sửa→review→publish→project pin→run trên data read-only, sau đó revoke làm job mới bị chặn.

## Skill Studio trên React
DAG editor là UI React dùng chung cho desktop và web W1. Finite graph validation, pinned versions, published/enabled/ready và quyền tool thuộc Python application layer; graph gửi vào backend là dữ liệu, không executable JavaScript. AI/tool outputs không được chuyển thành Electron IPC, shell command hoặc local file access.

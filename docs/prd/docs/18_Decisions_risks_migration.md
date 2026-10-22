> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 18 — Quyết định mở, rủi ro và migration

## Decision register

| ID | Cần quyết định | Owner / gate chặn | Default đề xuất |
|---|---|---|---|
| DEC2-01 | Revit exact major/build, OS, cloud/central/standalone | REV+PO / P0 PoC, xác nhận lane trước P1 | P0 PoC chỉ chạy lane tham chiếu Revit 2025/.NET8; lane thật của người dùng phải được REV+PO xác nhận bằng văn bản trước gate P1. Adapter lane khác chỉ tạo sau xác nhận; P1 BLOCKED cho tới khi PoC lặp lại trên lane thật nếu khác 2025 |
| DEC2-02 | CLOSED: desktop stack và web sequencing | Người dùng / 15-10-2026 | Electron+React/TS; Python/FastAPI; C# agent/add-in; Next.js deferred W1 |
| DEC2-03 | Stable identity resolver/Save As và receipt storage | REV / P0 PoC, P5 write gate | Không ghi GUID tự động; fail-closed nếu identity chưa rõ |
| DEC2-04 | CLOSED: identity provider, tenant provisioning | Người dùng / 18-10-2026 | Keycloak tự host cạnh backend; mỗi tenant một realm; desktop là public client OIDC Code+PKCE, redirect loopback 127.0.0.1 port động. Data residency theo nơi host (DEC2-16) |
| DEC2-05 | Ai được tạo/giao/verify issue, dual control design | PO+SME / P2 | Reviewer tạo/giao, assignee xử lý, reviewer khác assignee đóng |
| DEC2-06 | File quotas/retention/rights/parser licenses | PO+OPS / P2/P4/P6 | Giới hạn đề xuất chương04; chưa hợp thức hóa mọi nguồn |
| DEC2-07 | CLOSED: method đầu tiên | Người dùng / 18-10-2026 | HVAC — Tải lạnh là vertical slice P5; basis/tiêu chuẩn và fixture do SME duyệt trước approved; 11 tab còn lại giữ draft/demo badge hoặc unavailable |
| DEC2-08 | CLOSED: AI provider/models/egress/cost caps | Người dùng / 18-10-2026 | Provider cấu hình được theo tenant: Anthropic, OpenAI hoặc endpoint tương thích OpenAI (base URL + API key); chi tiết mục Chốt 18/10/2026 |
| DEC2-09 | Workload/performance budgets, transform tolerance | QA+SME+REV / trước capability gate | Benchmark fixtures trước công bố SLA |
| DEC2-10 | Production SLO/RPO/RTO/deployment ownership | OPS+PO / mỗi release | RPO24h/RTO4h pilot để ước lượng, chưa cam kết |
| DEC2-11 | Roadmap optional E1 và đội/ngân sách | PO / sau P3 hoặc theo nhu cầu | Disabled; không chặn release cộng tác |
| DEC2-12 | Document sheet mapping/calibration profile | REV+SME / P3 | Chỉ supported sheet/view mappings có fixture, không suy XYZ từ PDF |

## Rủi ro ưu tiên

Sai document/session hoặc stale approval có thể ghi/focus sai vị trí: chặn bằng identity/hash/recheck và negative live tests. Không có auth/shared store khiến issue chỉ tồn tại một máy: P2 phải demo hai tài khoản/thiết bị thật. Source/OCR sai làm method sai: independent golden và SME, không tăng confidence thay verification. Scope mở rộng AI/CAD dễ làm trễ phần review: release P2/P3 riêng. Parser/Family/version incompatibility: support matrix và feature flags; không silently skip unsupported. Electron/native bridge exposure được kiểm bằng IPC negative tests; browser-to-device chỉ mở sau W1 gate.

## Migration v1.1 → v2.1

`planning/legacy-map.csv` map đủ75 REQ cũ sang R2; chữ “preserved” nghĩa đã đưa vào spec, không nghĩa implementation done. Shared identity/project/issue đẩy sớm P2. Write G1 cũ chuyển P5; read-only/gate logic vẫn được xây trước. Skill authoring giữ P4; binding design→existing elements giữ P5 không đợi CAD placement P6. Docs/routing/family generation ở E1 theo profile riêng. Limits/atomicity/receipt/Undo/coverage/provenance được giữ.

Khi có database thực: migration trên bản sao, backup/hash, map IDs và tenant/project, preserve original timestamps/revisions và audit. Local HTML import là **untrusted draft import**: demo data không thành production evidence, role mẫu không thành membership, token không được import, old source path không là trusted document binding. Issue có source refs không resolve giữ historical screenshot + MAPPING_REQUIRED. Mỗi batch import có manifest/dry-run/conflicts, user xác nhận các mapping; rollback bằng restore snapshot test được, không xóa source cũ ngay.

Gói này là rewrite đầy đủ; không cung cấp patch tự động vào code/UI/backend. UI reference giữ nguyên SHA-256 để so chiếu. Lịch sử requirements cũ giữ IDs trong mapping; R2 không đổi nghĩa REQ cũ.

## Chốt bổ sung v2.1

- DEC2-03: lựa chọn cơ chế receipt đã chốt ở mức spec là ExtensibleStorage/DataStorage schema GUID nêu chương06; **PoC vẫn OPEN** trước gate P0/P5: rollback/Undo, save/reopen, journal mismatch, worksharing và capacity. Thất bại phải sửa ADR, không bỏ receipt.
- DEC2-09: mặc định scope và admission budgets đã được ghi ở chương09/13; values là đề xuất chưa benchmark, SME/REV/QA xác nhận trước enable geometry. ALL_MODEL không còn là fallback mặc định.
- DEC2-13: fixed AddInId/installer signing identity và expectedAdapterBuildHash của từng lane được release owner chốt trong manifest ở P0; fail-closed khi mismatch.
- API readiness: mọi operation ghi phase P1/P2/P3 trong catalog phải SCHEMA_BASELINE trước đóng P0. Runtime implementation vẫn theo phase; response CAPABILITY_NOT_ENABLED nếu action chưa bật.

Review v2.0 được giữ nguyên trong `review/yeu_cau_chinh_sua_mach_bim_spec_v2_0.md`; xem `review/resolution.md` và checklist tự kiểm. IDs bị thay bằng subtasks được map tại `planning/task-migration.csv`; không đổi nghĩa requirement cũ.

## Decision delta v2.2
- DEC2-14 CLOSED (người dùng, 18/10/2026): giữ pin exact hiện tại của `apps/desktop` (Electron 44.9.0, React/Vite theo package.json; đổi pin phải qua PR có test); Electron Forge với maker Squirrel.Windows (cài per-user), auto-update qua feed HTTPS (GitHub Releases hoặc feed nội bộ), fuses bật lúc build. Code signing là bước tùy chọn của pipeline, bật khi có cert; bản P0/PoC chưa ký và không phát hành ra ngoài nhóm pilot. Signing cert owner do PO chỉ định khi mua cert.
- DEC2-15 OPEN, FE+QA/P0: PDF/worksheet fixtures, hardware profile và budget RAM/CPU/latency. PoC không đạt phải chỉnh implementation/budget có evidence, không bỏ source/revision invariants.
- DEC2-16 CLOSED 19/10/2026 (hosting, object store, PostgreSQL); OIDC audience và job retention/lease defaults khóa ở task C P1 — xem mục Chốt 19/10/2026.
- DEC2-17 DEFERRED, PO+FE+BE/W1: Next.js deployment/auth strategy và device relay contracts; không chặn desktop release.
- DEC2-18 OPEN, PO+BE/P7: mô hình license (tenant seat, grace offline 14 ngày, hành vi hết hạn) theo default chương14; chốt thương mại trước P7.
- DEC2-18 interim (2026-10-21), vẫn OPEN cho mô hình thương mại: default tạm đang áp dụng — mọi tenant `ACTIVE`, không đếm seat nên không bao giờ sinh `NO_SEAT`, `modules` lấy từ cấu hình backend, `licenseToken` là JWS ES256 do backend ký với `exp = checkedAt + 14 ngày`, và `interim: true`; khi chốt mô hình thương mại, contract giữ nguyên.
- DEC2-19 CLOSED ở mức spec, PoC P5, BE+REV: approval token do backend ký, bind approvalId/operationId/changeSetId/planHash/scopeHash/policyHash/actor/device/epoch/exp, audience add-in; agent và add-in verify chữ ký; named pipe không là trust boundary. Chi tiết chương22/23.
- DEC2-20 CLOSED ở mức spec, PoC P1, FE+BE: device enrollment và credential agent theo chương22; operations enrollDevice/rotateDeviceCredential/revokeDevice/listDevices là DESIGN_CATALOG_ONLY, khóa schema trong task C của R2-DESKTOP-02 trước implement.
- Idempotency-Key một nguồn: renderer gửi `intentId`, main dẫn xuất và điền key (chương22); không có đường thứ hai.

Migration v2.1→v2.2 là cập nhật thiết kế, chưa chuyển code production. Giữ 99 requirement IDs, 75 legacy mapping, receipt/geometry/worksharing limits. Thay ADR2-02/12; các mục v2.1 về WPF/WebView2 hoặc Python optional được supersede. 11 requirements bổ sung có IDs mới. Không đổi REST /v2, MCP pin hoặc Revit wire2.1 chỉ vì tên tài liệu2.2.

## Chốt 18/10/2026

- **DEC2-08 — AI provider.** Admin chọn provider theo tenant trong Settings: `anthropic`, `openai` hoặc `openai_compatible` (base URL + API key, ví dụ gateway nội bộ). Model ID chính xác và budget (tokens/cost/tool calls theo project/tháng) là cấu hình tenant. Provider gateway ở backend giữ API key dưới dạng `credentialRefs` (`settings.json`); key không bao giờ nằm trong `values`, renderer, log hay export, và desktop không gọi provider trực tiếp. Egress chỉ tới đúng endpoint đã cấu hình (allowlist); mặc định không gửi tài liệu project khi tenant chưa bật. `testConnection` kind `PROVIDER` chỉ dùng synthetic prompt. Cách nhập/xoay API key qua API (operation lưu credential) chưa có trong contracts: BE khóa schema trước khi UI nhập key; tới lúc đó key được đặt qua cấu hình backend.
- **DEC2-04 — Keycloak.** Realm theo tenant, client public cho desktop (PKCE S256, không client secret), access token ngắn hạn, refresh token xoay vòng; audience/issuer cấu hình trong `desktop-config.json`. HTTPS bắt buộc cho issuer/endpoint.
- **DEC2-07 — HVAC Tải lạnh.** Engine ở backend Python; desktop chỉ worksheet, hiển thị run và báo cáo. Method chỉ `approved` khi SME duyệt basis, đơn vị và fixture suite.
- **DEC2-14 — Forge + Squirrel.** Như mục DEC2-14 ở trên.

## Chốt 19/10/2026

- **DEC2-16 — Hosting tự host bằng Docker Compose.** Dev và pilot chạy trên một máy chủ on-prem hoặc VPS bằng Docker Compose: PostgreSQL, object store RustFS (API S3, image `rustfs/rustfs`), Keycloak (DEC2-04), API FastAPI và Python job worker là các service riêng. Cùng file compose dùng cho máy dev. Code chỉ dùng API S3 chuẩn và PostgreSQL chuẩn để chuyển lên cloud sau không phải sửa domain. Backup PostgreSQL và object store theo RPO/RTO của DEC2-10 (vẫn OPEN). OIDC audience của API và mặc định job retention/lease là cấu hình, khóa trong task C của P1; giá trị đề xuất ở chương 23 chưa phải cam kết.

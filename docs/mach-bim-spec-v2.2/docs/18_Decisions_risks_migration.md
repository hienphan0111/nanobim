> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 18 — Quyết định mở, rủi ro và migration

## Decision register

| ID | Cần quyết định | Owner / gate chặn | Default đề xuất |
|---|---|---|---|
| DEC2-01 | Revit exact major/build, OS, cloud/central/standalone | REV+PO / P0 PoC, xác nhận lane trước P1 | P0 PoC chỉ chạy lane tham chiếu Revit 2025/.NET8; lane thật của người dùng phải được REV+PO xác nhận bằng văn bản trước gate P1. Adapter lane khác chỉ tạo sau xác nhận; P1 BLOCKED cho tới khi PoC lặp lại trên lane thật nếu khác 2025 |
| DEC2-02 | CLOSED: desktop stack và web sequencing | Người dùng / 15-10-2026 | Electron+React/TS; Python/FastAPI; C# agent/add-in; Next.js deferred W1 |
| DEC2-03 | Stable identity resolver/Save As và receipt storage | REV / P0 PoC, P5 write gate | Không ghi GUID tự động; fail-closed nếu identity chưa rõ |
| DEC2-04 | Identity provider, tenant provisioning, data residency | PO+BE / P2 | OIDC; shared service một region đã chọn |
| DEC2-05 | Ai được tạo/giao/verify issue, dual control design | PO+SME / P2 | Reviewer tạo/giao, assignee xử lý, reviewer khác assignee đóng |
| DEC2-06 | File quotas/retention/rights/parser licenses | PO+OPS / P2/P4/P6 | Giới hạn đề xuất chương04; chưa hợp thức hóa mọi nguồn |
| DEC2-07 | Một method đầu tiên và tiêu chuẩn/basis áp dụng | SME+PO / P5 | Chọn từ12 tabs, không coi công thức prototype là approved |
| DEC2-08 | AI provider/models/egress/cost caps | PO+AI / P4 | Tắt egress tới provider chưa allowlist |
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
- DEC2-14 OPEN, TL+OPS/P0: exact Electron/Chromium/Node/React/Python/.NET pins, Forge maker, signing cert owner/feed và release channels; lựa chọn Electron đã ACCEPTED, không cần xin chọn framework lại.
- DEC2-15 OPEN, FE+QA/P0: PDF/worksheet fixtures, hardware profile và budget RAM/CPU/latency. PoC không đạt phải chỉnh implementation/budget có evidence, không bỏ source/revision invariants.
- DEC2-16 OPEN, BE+OPS/P1–P2: hosting on-prem/cloud, object store, PostgreSQL, OIDC audience và job retention/lease defaults.
- DEC2-17 DEFERRED, PO+FE+BE/W1: Next.js deployment/auth strategy và device relay contracts; không chặn desktop release.
- DEC2-18 OPEN, PO+BE/P7: mô hình license (tenant seat, grace offline 14 ngày, hành vi hết hạn) theo default chương14; chốt thương mại trước P7.
- DEC2-19 CLOSED ở mức spec, PoC P5, BE+REV: approval token do backend ký, bind approvalId/operationId/changeSetId/planHash/scopeHash/policyHash/actor/device/epoch/exp, audience add-in; agent và add-in verify chữ ký; named pipe không là trust boundary. Chi tiết chương22/23.
- DEC2-20 CLOSED ở mức spec, PoC P1, FE+BE: device enrollment và credential agent theo chương22; operations enrollDevice/rotateDeviceCredential/revokeDevice/listDevices là DESIGN_CATALOG_ONLY, khóa schema trong task C của R2-DESKTOP-02 trước implement.
- Idempotency-Key một nguồn: renderer gửi `intentId`, main dẫn xuất và điền key (chương22); không có đường thứ hai.

Migration v2.1→v2.2 là cập nhật thiết kế, chưa chuyển code production. Giữ 99 requirement IDs, 75 legacy mapping, receipt/geometry/worksharing limits. Thay ADR2-02/12; các mục v2.1 về WPF/WebView2 hoặc Python optional được supersede. 11 requirements bổ sung có IDs mới. Không đổi REST /v2, MCP pin hoặc Revit wire2.1 chỉ vì tên tài liệu2.2.

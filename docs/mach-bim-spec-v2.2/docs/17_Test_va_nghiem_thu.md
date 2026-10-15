> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 17 — Kiểm thử, fixtures và evidence

## Test layers

| Layer | Chứng minh | Không chứng minh |
|---|---|---|
| Document validator của gói này | IDs/dependencies/links/schemas/examples và HTML reader nhất quán | App/AI/Revit đã implemented |
| Domain unit/property | State machine, units, scope, hashes, deterministic math | API auth hoặc Revit transaction |
| Contract/adapter fake | DTO/error/state mapping và consumer compatibility | Live Revit correctness |
| DB/blob integration | Isolation, ETag/idempotency, outbox, immutable assets, restore | View focus hoặc commit model |
| UI flow/accessibility | Routes, tabs, dirty state, panel/context, keyboard | Technical engineering result |
| Windows/Revit integration | API context, identity, capture/focus, commit/Undo/recovery | Các major/build chưa chạy |
| SME golden / AI evaluation | Calculation domain/ground truth, answer/citation quality trên bộ đã khóa | Tuân thủ tất cả tiêu chuẩn hoặc tài liệu |
| Pilot | Time/quality/rework trong workload đã định | Universal productivity claim |

`test-cases.csv` gồm hai ca bắt buộc mỗi R2 và cross-module INT2; đây là thiết kế test **NOT_RUN**. QA tách thêm equivalence/boundary permutations khi implementation chốt, không dùng số lượng test làm quality score.

## Fixture catalog bắt buộc

- F-SYN: two tenants/3 projects/5 roles, active+revoked users, same issue concurrency, fake clock và seeded IDs.
- F-DOC: native PDF/scan/rotated crop/missing font/broken page, multiple revisions, reports; rights và expected anchors xác nhận.
- F-RVT: đúng major/build, host+2 repeated links, duplicate names, standalone/central/cloud theo lane, unsaved/Save As, deleted targets, worksharing locks, read-only params; reset bằng bản sao.
- F-CALC: ≥20 golden+10 edge mỗi method phát hành, independent SME signed, dimensional/locale/null/zero tests.
- F-CAD/F-FAMILY: known transform/control points, units ambiguity, xrefs, mapping collisions, host/connectors/type incompatibilities.
- F-KB/AI: rights/ACL/conflicting standards/no-answer/injection cases; sources approved vs unpublished, citation expected.
- F-OPS: DB/blob backups, disk-full, killed worker, network timeout, duplicate/reordered events, installer clean machine.

Fixture manifest: id/version/hash, owner, rights, exact environment, reset steps, expected outputs/oracle, confidential data handling, held-out flag. Không upload model khách hàng sang provider để làm test khi chưa có quyền.

## Critical integration suite

Các INT2 mô tả detailed setup/actions/assertions trong CSV: wrong-doc response race, capture/focus identity, two-user issues, page/revision pin, snapshot mid-read mutation, lost ACK, Undo, partial batches, revoke ACL/citation, stale skill/hash, provider injection, method/report stale, offline reconnect, restore, installer lane và QTO export. Every critical negative must pass trước mở capability. UNKNOWN state không được miễn test bằng chuyển FAILED chung.

## Performance budgets đề xuất để đo

| Workload cố định | Mục tiêu ban đầu / cách đo |
|---|---|
| Shared list 50 rows / project10k issues | API p95≤500ms, UI filter/render≤1s warm; record hardware/network |
| Health/context, Revit idle | p95≤2s; BUSY tách riêng, không lấy queued wait làm lỗi thành công |
| Focus đã mở model/view | p95≤3s sau queue được thực thi; verify target, không chỉ dispatch |
| Snapshot10k elements ×20 fields | ≤30s và responsive progress; RAM budget ghi theo workstation |
| Rule/QTO trên snapshot10k | ≤10s mỗi approved profile; exact coverage, correctness trước speed |
| CAD50k entities / placement100 candidates | Parser/preview budget chốt sau P0/P6 spike; đo p50/p95/RAM/cancel và commit duration |
| PDF100 pages / video30min / XLSX10k formula cells | Từng pipeline benchmark throughput, page failure, cost và memory; gate chưa đạt nếu chưa có budget được duyệt |
| Geometry/connectivity model50k elements | Phân workload/link density; p95 và unsupported counts; DEC2-09 khóa budget |

Các threshold chưa có live benchmark, không là SLA. Production SLO, capacity và quotas chỉ chốt sau DEC2-06/09. Mọi benchmark có cold/warm runs, count, p50/p95, failures, environment và fixture hash; không loại outlier lỗi để làm đẹp.

## Pilot và release gate

Paired pilot đề xuất ít nhất10 người ×3 nhiệm vụ tương đương, counterbalance thứ tự để giảm learning effect. Báo median/IQR và bootstrap95% CI của paired time savings, gồm review/rework/waiting; đồng thời issue misses/false positives/design errors. Mục tiêu25% chỉ đạt khi lower bound CI≥25% và chất lượng không giảm theo tolerance SME đã chốt; median≥25% riêng lẻ chưa đủ. Nếu mẫu nhỏ/CI rộng, ghi inconclusive, mở rộng pilot hoặc hạ claim, không sửa dữ liệu.

Release có approved ReleaseScope, support matrix, requirement→task→test evidence, critical test100%, không blocker/critical chưa xử lý, known limitations, rollback/restore drill và PO/TL/QA/SME sign-off. Evidence ghi build/commit, fixtureHash, environment, test ID, actual result, screenshot/log redacted, reviewer. Dùng `templates/test-evidence.md`.

## Coverage tăng cường theo review v2.1

TC2 nhóm P0/P1/P2 và WRITE ở P5 có setup/input, bước numbered, expected và named fixture cụ thể trong CSV; không còn copy nguyên must vào steps. R2-C/R2-V acceptance pin contract target, error code và fixture scenario. Sub-task high-risk có test mapping riêng, WBS không giữ parent -I như task thực thi 2–5 ngày cho cả engine.

Bổ sung fixtures F-RVT-RECEIPT (commit/rollback/Undo/receipt-only/missing/pruning), F-RVT-WORKSHARING (hai user, OwnedByOtherUser, UpdatedInCentral, DeletedInCentral, race), F-OPS-UPGRADE (hash mismatch/DLL lock), F-RVT-GEOMETRY-BUDGET (scope, solids/connectors estimate). Gates P0 phải có schema của tất cả operations P1–P3, bundled refs self-contained, generated-client/negative validation; đó là contract readiness, chưa là service implemented.

## Kiểm thử Electron/backend bổ sung
- Contract: IPC allowlist, origin/frame/session, malformed payload, oversize, unknown method, same idempotency key khác payload, không token trong result/event.
- Desktop: menu/deep link, IME tiếng Việt, DPI/multi-monitor, PDF pin qua crop/rotation/zoom, paste100 cells, virtualized tables, app asset loading offline.
- Lifecycle: crash renderer/main trong lúc job chạy; restart nhận lại job, không nhân đôi lệnh; logout trong lúc stream; dispose listeners.
- Python: job lease expiry/stale fencing token, kill worker sau object upload trước DB publish, duplicate outbox, tenant revoke trước run.
- Release: máy Windows sạch không Node/Python dev, signature/hash, staged upgrade, add-in locked, mixed versions và schema-compatible rollback.
- Web W1: separate browser auth/CSRF, API parity, device ownership/revoke/offline/session mismatches. Không dùng Electron pass làm web pass.

UI automation dùng component tests + Electron end-to-end harness trên Windows; adapter live Revit test riêng. Exact test framework/version khóa P0; không dùng DOM mock để nghiệm thu packaged Electron/PDF rendering hoặc Revit. Budgets đề xuất và workloads ở chương22, cần hardware manifest/actual measurements trước claim.

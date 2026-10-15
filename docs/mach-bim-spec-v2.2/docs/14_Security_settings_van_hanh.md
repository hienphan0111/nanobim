> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 14 — Cài đặt, bảo mật, offline và vận hành

## Bảy trang cài đặt ứng dụng

| Trang | Trường và hành vi | Phạm vi |
|---|---|---|
| Provider | endpoint allowlist, model/task mapping, secretRef, egress/budget; Test synthetic, Save/Revert | Org/project policy + user credential refs |
| MCP | transport/endpoint, pairing, tool mapping, protocol pin, testedConfigHash, capability | Device/user trong allowlist |
| Runtime/Revit-worker | exact lane/build, worker status, queue/job limits, restart an toàn | Device; không restart khi commit |
| Permissions & budgets | roles, quotas, capability grants theo bảng canonical chương02 (issue.verify, model.approve, model.execute…), approval policy | Org/project admin đúng quyền |
| Data | cache size/retention, backup/export/import/reset scope | Không xóa shared evidence bằng nút clear cache |
| Appearance | density/theme, language (vi mặc định, en optional; chuỗi UI và message lỗi lấy từ catalog theo key/error code, không dịch chuỗi tự do), timezone display, panel ratio | User/device |
| Diagnostics | health, versions, correlation ID, redacted bundle preview | User support; quyền export riêng |

Form giữ draft; Test pin configHash, sửa endpoint/model/credential invalidate test. Save cho policy invalid bị field errors. Secrets chỉ nằm OS credential vault/server secret manager, UI giữ reference/masked indicator; không localStorage, source HTML, logs, export hay URL. Cấu hình user không nới quota/policy tổ chức.

## Threat boundary và controls

| Rủi ro cụ thể | Control / negative test |
|---|---|
| User sửa projectId/sourceId | Server ACL ở query/mutation/blob/citation/job/events; cross-tenant suite |
| Malicious PDF/CAD/XLSX | Quarantine, sandbox parser, size/time caps, MIME sniff, no macros/code |
| Prompt injection trong tài liệu | Treat as data; allowlist use cases; no authority from retrieved text |
| Website khác gọi localhost | Origin/auth/pairing/loopback; không wildcard CORS hay token in query |
| Arbitrary file/url focus | Asset IDs/allowlist; no open path từ issue; SSRF block private metadata endpoints |
| Stale approval/context | Revalidate role/hash/session/epoch trước effect; no bypass từ annotation |
| CSV/HTML injection | Neutralize formula text, escape HTML, CSP/offline reader không raw user HTML |
| Credential leak | SecretRef, redaction, no prompt bytes default, support bundle preview |

Audit append-only gồm actor/action/entity/revision/outcome/operation/correlation/policy; không lưu raw credential. Downloads và export có audit theo policy. Logs/telemetry giữ metadata và timing mặc định; full content debug cần scope/retention/user action riêng. Tenant isolation không phụ thuộc client filter hoặc vector search filter duy nhất.

## Telemetry và logging policy (đề xuất, DEC2-16)

- Đích: diagnostics endpoint của backend tenant (schema khóa trong task C P1); không gửi third-party analytics mặc định. Org policy có thể tắt hoàn toàn và app vẫn hoạt động.
- Thu mặc định: version/lane, operationId/correlationId, error code, timing p50/p95, queue/stale metrics, outcome. Không thu nội dung tài liệu, prompt/response AI, tên file, đường dẫn, email hay token.
- Redaction trước khi rời máy: đường dẫn Windows, email, chuỗi dạng token/JWT, tên người trong message; danh sách regex dùng chung main/agent/backend và có unit test.
- Retention đề xuất: metrics 30 ngày, diagnostics gắn audit 90 ngày, support bundle do user tạo giữ tới khi user xóa. Debug full content cần scope riêng, hiển thị cho user và hết hạn sau 24 giờ.

## Entitlement và license (đề xuất, DEC2-18)

License theo tenant với số seat đồng thời theo user, không theo máy. Kiểm online khi đăng nhập và tối thiểu mỗi 24 giờ; offline grace 14 ngày dựa trên license token ký có expiry lưu trong vault. Hết hạn hoặc hết seat: chặn job và mutation mới, vẫn cho đọc evidence, export dữ liệu có quyền và reconcile operation đang mở; không cắt transaction. Module rights là claims trong license token; UI disabled có lý do. Chốt thương mại tại DEC2-18 trước P7 (R2-SETTINGS-07).

## Offline và recovery

Offline cache có TTL và namespace user/tenant/project; logout xóa credential/session và đóng background work, dữ liệu cache theo encryption/retention policy. Offline cho xem cache được phép và draft; issue assignment/approval/publish/execute phải online với authority cần thiết. Reconnect reauth, permissions refresh, query operation status, pull events cursor, diff drafts; không last-write-wins cho server conflict.

Giá trị mặc định đề xuất (DEC2-06/DEC2-16 phê duyệt; là cấu hình, không hard-code):

| Mục | Default đề xuất |
|---|---|
| Offline cache TTL / dung lượng | 7 ngày kể từ lần sync thành công; 2 GiB mỗi project namespace, loại bỏ LRU theo revision |
| Mã hóa cache và draft | SQLite của agent với khóa AES-256 do DPAPI per-user bọc; blob mã hóa AES-GCM; không dùng plain SQLite. SQLCipher chỉ khi cần query trên trường mã hóa, chốt trong task C P1 |
| Idempotency record | 7 ngày (chương05) |
| Job row sau terminal state | 90 ngày; staging/orphan object 7 ngày |
| Audit | ≥5 năm hoặc theo hợp đồng; archive project không xóa audit |
| SSE replay cursor | 24 giờ |
| Signed URL | 5 phút (chương04) |
| Device credential | 30 ngày, rotate khi agent online (chương22) |
| Approval token | 15 phút (chương06/22) |
| Draft offline | Không TTL; cảnh báo khi >30 ngày chưa gửi |

Ma trận hành vi theo trạng thái mạng và token:

| Hành động | Online, token hợp lệ | Offline, token còn hạn | Offline, token hết hạn |
|---|---|---|---|
| Xem cache project/issue/tài liệu | Có, refresh nền | Có, banner STALE kèm thời điểm sync | Chỉ đọc nếu cache còn TTL và policy cho phép; banner yêu cầu đăng nhập |
| Soạn/lưu draft issue, comment, worksheet | Có | Có; agent ACK, nhãn CHƯA GỬI | Có, draft giữ local mã hóa |
| Tạo/giao/transition issue, approve, publish, execute | Có | Chặn; draft vào outbox, không báo đã giao | Chặn |
| Capture/focus Revit | Có | Có nếu local session hợp lệ và quyền cache còn TTL | Chặn |
| Download bytes mới | Có | Chặn | Chặn |
| Logout | Revoke session, xóa credential, giữ draft mã hóa | Xóa credential local; revoke khi online | Như offline |

Backup gồm DB+object versions+ACL+encryption keys references/config và manifest; index rebuildable. Restore drill trên môi trường sạch kiểm cả bytes lẫn quyền và citations. Mục tiêu đề xuất RPO24h/RTO4h cho pilot nhỏ, cần DEC2-10 xác nhận chi phí/hạ tầng. Không phục hồi Revit model bằng rollback DB.

Release ký installer, version lane matrix, canary feature flags và kill switch job mới. Kill switch không cắt transaction đang commit; chờ safe checkpoint/reconcile. DB migration expand/contract; rollback binary chỉ khi schema compatible. Diagnostics đủ operationId để trace UI→API→worker→adapter/provider; metric p50/p95, errors theo code, queue depth, stale age, recovery outcomes.

## Nâng cấp an toàn khi Revit đang mở

Updater kiểm danh sách Revit.exe dùng target lane trước khi replace hoặc rollback add-in. Còn process → yêu cầu user lưu/đóng thủ công, trạng thái RESTART_REVIT_REQUIRED; không kill, không overwrite hoặc thay worker active sang build không tương thích. Staging/download không có effect lên current installation. Nếu worker/adapter lệch do cập nhật dở, handshake khóa capability và hiển thị expected/actual hash; repair từ signed manifest rồi restart. Fixture F-OPS-UPGRADE gồm DLL locked, restart bị hủy, process mới mở trong khi update và rollback sau copy failure.

## Electron control bổ sung
App renderer sandbox, contextIsolation=true, nodeIntegration=false; validate origin/frame/sender, không expose raw IPC. Credentials thuộc main/OS vault, backend server secrets và agent device credential theo audience; không localStorage token. OIDC desktop qua system browser+PKCE. PDF/HTML không nhận bridge. New window/navigation bị kiểm soát. Contract trường độc hại bị từ chối trước side effect; xem chương22.

App updater, agent updater và add-in installer phối hợp qua signed release manifest. Giữ unchanged DLL lock/build hash/reconcile guards; updater Electron không được coi là updater toàn hệ thống. Không elevate renderer/main; install step cần quyền riêng không biến runtime app thành admin.

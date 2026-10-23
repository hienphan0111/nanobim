> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.

# 22 — Electron desktop, IPC và trải nghiệm làm việc

![Process và trust boundary](../diagrams/09-electron-boundaries.svg)

## Cấu hình và phân tách process

Desktop Windows x64; Electron stable được pin exact ở P0, không dùng latest floating. Main/preload TypeScript, renderer React/TypeScript/Vite. Electron Forge là pipeline đóng gói cơ sở; maker/signing/feed phù hợp môi trường doanh nghiệp phải khóa ở DEC2-14. Không cần Node server Next.js trên máy người dùng. Electron và Chromium/Node được phân phối theo bộ runtime của Electron, không nâng Node bên trong độc lập.

BrowserWindow: contextIsolation=true, nodeIntegration=false, sandbox=true, webSecurity=true. App assets qua secure custom origin app://mach-bim, không raw file:// cho nội dung có quyền bridge. Production CSP mặc định script-src 'self', object-src 'none', base-uri 'none'; worker-src chỉ cho PDF worker nội bộ và URLs được xác nhận. Dev server/HMR chỉ ở build dev, không shipping CSP ngoại lệ rộng.

Main từ chối navigation/window.open ngoài app origin. Mở link ngoài bằng hành động người dùng, allowlist scheme/URL và không hỗ trợ javascript:/file:/UNC. PDF/HTML lấy từ tài liệu không được thực thi script cùng quyền app. HTML report đã sanitize trong frame sandbox không bridge; PDF.js chạy assets đã pin, không coi PDF JavaScript là capability của app.

Electron fuses khi đóng gói: RunAsNode=off, EnableNodeOptionsEnvironmentVariable=off, EnableNodeCliInspectArguments=off, OnlyLoadAppFromAsar=on, EnableEmbeddedAsarIntegrityValidation=on, EnableCookieEncryption=on. DevTools và remote debugging tắt trong build production; chỉ build dev có cờ riêng mới bật. Update feed: HTTPS với public key của release signing pin trong app, manifest ký tách rời, từ chối downgrade và artifact có hash không nằm trong manifest; installer ký Authenticode. Fixture F-DESKTOP-RELEASE thêm ca fuses sai và manifest ký bằng key không pin.

## UI và platform ports

Giữ 15 route gốc, 4 discipline submenus, 12 worksheet tabs và two-panel workspaces. Dùng app router client-side; deep link từ OS chỉ chứa project/issue IDs, không access token, file path hay command thực thi. Nhận link chưa đăng nhập thì lưu intent, hoàn tất auth rồi resolve ACL trước điều hướng; click link không tự execute write.

Các ports: AuthPort, BackendPort, RevitPort, AssetPort, ClipboardPort, NotificationPort, DiagnosticsPort. Shared React packages không import electron hoặc next/*. Desktop adapter chuyển vào preload; web adapter W1 dùng browser/API. API client tạo từ OpenAPI, lỗi nghiệp vụ xử lý chung; renderer có thể kiểm input nhanh nhưng server/agent vẫn validate lại.

## Authentication và credentials

Dùng OIDC Authorization Code + PKCE qua system browser, không form đăng nhập embedded. Main tạo state/nonce/verifier và loopback callback tạm thời chỉ bind 127.0.0.1 với port động; TTL 120 giây, one-shot, đóng sau hoàn tất/hủy. Đây là callback đăng nhập, không mở Revit control port. Exact redirect registration/IdP ở DEC2-04.

Main giữ access token trong memory, refresh credential trong Windows credential vault/DPAPI theo user. Không trả token/refresh token/PKCE verifier qua bridge, log hoặc export. Renderer nhận principal/capability summary. BackendPort của desktop đi qua main với enum operation allowlist và DTO; main không cung cấp arbitrary URL fetch. Agent lấy device-scoped authorization riêng, không forward token sai audience. Logout revoke local sessions/subscriptions và ngăn job mới; transaction đang commit đi tới checkpoint an toàn rồi reconcile, không kill.

## Device enrollment và credential của agent (DEC2-20)

1. Sau lần đăng nhập OIDC đầu trên máy, main tạo `deviceId` (UUID, lưu DPAPI theo user) và gọi `enrollDevice` với user token, hostname, OS build, agent build hash và các adapter lane đã cài. Backend ghi Device {deviceId, userId, tenantId, status ACTIVE|EXPIRED|REVOKED, lastSeen} và trả device credential: refresh grant audience `mach-agent`, scope `device:<deviceId>`, capability `model.read` theo membership hiện hành của user.
2. Main lưu device credential trong Windows credential vault và trao cho agent qua named pipe chỉ sau khi xác thực peer (mục Main → agent). Agent giữ trong memory và vault entry riêng; không ghi SQLite, log hay export. Renderer không bao giờ thấy credential này; không dùng user access token của desktop làm credential agent.
3. Agent dùng device credential cho sync bindings, snapshot upload và event cursor. TTL đề xuất 30 ngày; rotate qua `rotateDeviceCredential` khi agent online quá 24 giờ hoặc khi main yêu cầu. Không rotate được → device EXPIRED, agent chỉ còn đọc cache theo ma trận offline chương14.
4. Thu hồi: logout chỉ revoke session, không hủy enrollment. `revokeDevice` (user với máy của mình, hoặc `org.admin`) đặt REVOKED: backend từ chối credential, main xóa vault entry, agent dừng sync và giữ draft mã hóa. `listDevices` phục vụ trang MCP/Runtime settings. Một user có nhiều device; một device thuộc một Windows SID.
5. Backend kiểm cả device ACTIVE và membership còn hiệu lực tại mỗi request dùng `model.read` scope device. Fixture F-DESKTOP-IPC thêm ca: credential sai audience, device REVOKED, SID khác, token user bị dùng thay credential agent.

Bốn operation trên chưa có trong operation-catalog (DESIGN_CATALOG_ONLY); task C của R2-DESKTOP-02 khóa schema trước implement P1.

## Renderer → main bridge v1

Hợp đồng tại contracts/desktop-bridge.json, desktop-command.json, desktop-result.json và desktop-event.json. Registry sinh từ các OpenAPI operations đã SCHEMA_BASELINE; tên shared.<operationId>/local.<operationId> phân biệt aliases. Published registry không chứng minh runtime đã triển khai: main chỉ bật method thuộc release feature flags và quyền user; methods tương lai trả CAPABILITY_NOT_ENABLED.

Preload cung cấp wrapper có kiểu theo nhóm (issues, projects, models, jobs...), không expose raw ipcRenderer. Envelope gồm bridgeVersion, requestId, rendererSessionId, method, payload và timeoutMs. Schema payload của từng method gồm path/query/header parameters đã xác định và body đúng DTO; không Authorization header do renderer cung cấp.

Main kiểm exact webContents/frameId, app origin, rendererSessionId, schema, method capability, deadline và message size trước dispatch. Chỉ main frame của workspace được gọi bridge. Request ID không thay Idempotency-Key và chỉ có một nguồn key: renderer đặt `intentId` (UUID ổn định cho một ý định của người dùng, giữ nguyên qua retry) trong envelope của mutation; main dẫn xuất Idempotency-Key = UUIDv5(namespace app, actorId + intentId), lưu bảng intent→key→payloadHash trước lần gửi đầu và tự điền header `Idempotency-Key` rồi mới validate payload và dispatch. Renderer không bao giờ đặt header này; cùng intentId khác payloadHash bị main từ chối 409 trước khi gọi API. Header trong desktop-command.json mô tả frame sau khi main đã điền.

Limits đề xuất: JSON frame ≤1 MiB, ≤32 in-flight requests/window, deadline read 30 giây, max call timeout 60 giây. Việc dài trả jobId; timeout UI không đồng nghĩa job bị hủy. PDF/RVT/ảnh truyền theo stream hoặc asset handle, không base64 qua IPC. Các giới hạn phải được khóa bằng fixtures/budget DEC2-15; vượt trả IPC_LIMIT_EXCEEDED trước side effect.

Response gồm requestId/method, ok và statusCode cùng result hoặc error; main strip response headers có credential. Event có sequence, rendererSessionId và event-envelope; duplicate eventId được dedup, gap phải resync. Unmount/logout dispose listener; renderer mới không nhận event session cũ.

## Main → agent và agent → add-in

Production mặc định named pipe, không mở HTTP Revit API cho LAN. Pipe ACL chỉ current Windows SID, không service Session 0; agent singleton theo user. Main xác thực peer agent bằng SID/PID, đường dẫn/certificate/build manifest; agent xác thực desktop peer và challenge nonce. Agent↔add-in kiểm process/session/lane và expectedAdapterBuildHash.

Framing: uint32 little-endian length + UTF-8 JSON, giới hạn 1 MiB; đóng kết nối khi frame lỗi, deadline bounded và backpressure. Handshake agent-channel-hello là metadata/challenge; nonce một mình không phải authentication. Cùng SID không bảo vệ khỏi toàn bộ malware cùng user; không tuyên bố stronger boundary. Credentials không nằm tên pipe/command line.

Approval token (DEC2-19): ApproveChange trả token compact do backend ký (Ed25519 hoặc ES256; key id trong release manifest, public key pin trong agent và add-in, rotate qua manifest ký). Claims: approvalId, operationId, changeSetId, planHash, scopeHash, policyHash, approverId, actorId, deviceId, epoch, iat, exp ≤15 phút, aud `mach-addin`, jti. Main chỉ relay token cùng ChangeSet qua pipe. Agent verify chữ ký/exp/aud/deviceId; add-in verify lại chữ ký, so planHash với ChangeSet nhận được và epoch với document hiện tại rồi mới mở Transaction; jti ghi journal để dùng một lần. Token không chứa credential và không cấp quyền cho ChangeSet khác dù bị lộ qua pipe. Pipe ACL/SID chỉ giảm bề mặt tấn công, không phải trust boundary.

local-openapi.yaml là projection DTO cho development HTTP façade; desktop main ánh xạ local.* registry vào named pipe use case. Không dùng OpenAPI server URL để tự bật loopback production. Handshake desktop-agent dùng agent-channel-hello; localHandshake là lệnh agent kiểm context/build của adapter, không nhầm hai bước.

## Viewer, tables và file access

PDF.js renderer + text layer + app annotation layer. Lưu pin theo documentRevisionId/pageIndex và tọa độ chuẩn của trang, chuyển đổi theo crop/rotation/zoom/DPI; PDF pixels không tự thành model XYZ. Viewer có virtualized pages, worker riêng, cancel render cũ, memory cache có budget và historical screenshot fallback. Không tự rewrite PDF gốc khi tạo issue.

QTO dùng server pagination/sort/filter cùng virtualized rows/columns. Worksheet phải PoC paste TSV từ Excel, multi-cell validation, keyboard navigation, IME tiếng Việt, undo/redo và immutable run. Không tính công thức có side effect trong renderer, không import file chứa macro vào runtime. Skill Studio dùng React component cho DAG nhưng finite graph validation/pinned tool execution thuộc backend.

File picker ở main trả handle ngắn hạn cùng filename/MIME/size; không trả quyền filesystem tổng quát. Upload stream từ main với grant đúng project/revision. `assets.upload` (BE-GAP-05) nhận `{projectId, handleId, purpose}` và trả `{uploadId, sha256, sizeBytes}`, không bao giờ trả URL ký sẵn; URL PUT phải là `https` (hoặc `http` chỉ trên `localhost`/`127.0.0.1`) và không được log. Lỗi typed: `UPLOAD_HANDLE_INVALID` (410, handle không có/hết hạn/của phiên khác), `UPLOAD_FILE_CHANGED` (409, size hoặc sha256 đổi khi đọc), `UPLOAD_REJECTED` (status 4xx của backend, code gốc ở `details.backendCode`), `UPLOAD_TRANSPORT_FAILED` (502, `retryable: true`, retry tạo upload intent mới). Export dùng save dialog, sanitize filename, user chọn đích; chỉ xuất dữ liệu có quyền. Mẫu worksheet/report và preview phải tránh HTML/CSV injection.

## Lifecycle và packaging

Đóng cửa sổ hỏi dirty drafts; agent không mất durable journal khi renderer/main tắt. Cho người dùng phân biệt đóng cửa sổ và thoát app. Agent chỉ sống độc lập khi user đồng ý chế độ background trong settings; không âm thầm autostart ở boot. Không auto replay mutation khi relaunch.

Release manifest pin desktop app/Electron/Chromium/Node, bridgeVersion, agent runtime/build, từng adapter lane/build và DB compatibility. Artifact URLs chỉ từ feed được trust; kiểm signature và SHA-256, staging trước switch. Không lấy installer executable path từ issue/chat. Add-in bị lock cần user lưu/đóng Revit; không kill process. Rolling upgrade phải từ chối mixed incompatible versions và giữ rollback tương thích schema.

P0 đo cold start, peak RAM toàn bộ process tree, CPU, bảng tính, PDF khi Revit đang mở. Fixture ban đầu: PDF A1 100 trang/20–50 MiB, 50 pins; QTO 50.000 rows nhưng page ≤100 theo API; worksheet 1.000×20 ô/paste100 cells; DPI100/150/200%. Proposed targets: cold start usable ≤5s, warm PDF page ≤1s, typed-input response p95≤100ms, query page p95≤1s ở RTT150ms. Đây là budget đề xuất cần hardware/profile approval, chưa là benchmark. RAM phải có mức trần được ký trong P0; không tự gán số MB thiếu evidence.

## Khởi tạo và ràng buộc phiên IPC

Main cấp rendererSessionId trước khi preload được khởi tạo. Preload gắn ID này vào mọi envelope; UI không được chọn hoặc thay ID. `desktop.bootstrap` trả dữ liệu khởi động trong phiên đã được main gắn với webContents/frame/origin. Tất cả response và event mang rendererSessionId; response phiên cũ bị bỏ sau reload. Native auth được dựng và kiểm thử với identity provider phát triển ở P1; cộng tác và phân quyền production vẫn là gate P2. Rủi ro chấp nhận: IdP production chốt ở DEC2-04 (P2) sau native auth P1, redirect/claims mapping có thể phải làm lại; giữ AuthPort là adapter duy nhất để giới hạn thay đổi.

Method không thuộc allowlist bị trả lỗi chuẩn với method `__invalid__`, không phản chiếu chuỗi tùy ý của caller. Với frame hỏng không có requestId hợp lệ, main ghi sự kiện đã làm sạch và đóng/từ chối frame; không tạo response giả gắn với request khác. Metadata phiên chỉ phục vụ correlation; không thay thế xác minh sender hoặc quyền tại backend/agent.

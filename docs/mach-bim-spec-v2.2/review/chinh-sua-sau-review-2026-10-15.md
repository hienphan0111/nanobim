# Chỉnh sửa sau review nội bộ — 15/10/2026

Review ba trục (nội dung chương, planning/contracts/validation, UI v6 đối chiếu spec) và các sửa đổi tương ứng. Số liệu gói không đổi: 110 requirements, 404 tasks, 247 test designs, 85 schemas, 84 examples, 62 bridge methods. Không thêm operation vào catalog; các operation mới được ghi DESIGN_CATALOG_ONLY và khóa schema trong task C.

## Mức Cao

| Phát hiện | Sửa ở |
|---|---|
| Tên capability không thống nhất (`issue.write`, `model.write`, VERIFY_CLOSE không có tên) | Chương02 thêm bảng "Capability canonical" (11 capability, scope, guard); chương08 transition table dùng đúng tên; chương05 thêm bảng operation → capability; chương14 trang Permissions trỏ về bảng; R2-PROJECT-01 |
| DEC2-01 lane Revit chưa chốt nhưng P0/P1 phụ thuộc | Chương18 DEC2-01: P0 PoC chạy lane tham chiếu 2025, xác nhận lane thật trước P1, P1 BLOCKED nếu khác; chương15 P0 gate; chương16 chỉ tạo lane đã PoC |
| Thiếu luồng device enrollment/credential agent | Chương22 mục mới "Device enrollment và credential của agent" (5 bước, TTL 30 ngày, revoke, fixture); DEC2-20; R2-DESKTOP-02 must; chương05 capability cho enroll/revoke |
| Đường approval token tới add-in còn mở, pipe không phải trust boundary | Chương22 đoạn "Approval token (DEC2-19)": backend ký, claims, aud add-in, jti một lần, add-in verify planHash/epoch; chương23 P5 trỏ về; DEC2-19 |

## Mức Trung

| Phát hiện | Sửa ở |
|---|---|
| MCP Streamable HTTP mâu thuẫn với "không mở HTTP" production | Chương06: HTTP MCP façade chỉ dev/compatibility, default off; worker loopback chỉ khi dev profile |
| Ba "bridge/version" dễ nhầm | Chương05 bảng version duy nhất; chương06 ghi rõ bridge v2 ≡ wire contract 2.1 |
| Diagram 05 thiếu REASSIGN từ OPEN/TRIAGED | `05-issue-state.mmd` thêm 2 cạnh; SVG thêm self-loop TRIAGED và nhãn "triage / reassign" |
| Không có mapping Job state ↔ Operation state | Chương23 bảng ánh xạ 8 hàng; UNKNOWN/RECONCILIATION_REQUIRED không gộp FAILED |
| Local registry P1 → shared P2 không có quy trình | Chương23 quy trình reconcile 5 bước, fixture F-SYNC-RECONCILE, gắn R2-PROJECT-06/R2-REVIT-03 |
| Licensing chỉ một câu ở P7 | Chương14 mục "Entitlement và license" (tenant seat, grace 14 ngày, hành vi hết hạn); DEC2-18 |
| Telemetry không có đích/consent/retention/redaction | Chương14 mục "Telemetry và logging policy" |
| Retention/TTL/cache "theo policy" không có số | Chương14 bảng default đề xuất 10 mục và ma trận offline × token |
| Electron hardening thiếu fuses/devtools/feed pinning | Chương22 đoạn fuses + update feed; R2-DESKTOP-04 must |
| Idempotency-Key hai nguồn | Chương22: renderer gửi `intentId`, main dẫn xuất và điền key; `desktop-command.json` thêm `intentId` optional ở 62 nhánh envelope |
| `format: uri` không được validator kiểm | `validation/requirements.txt` thêm rfc3986-validator; validator import để FormatChecker bật |
| `project-update.json` chấp nhận PATCH rỗng (và example là `{}`) | Schema `minProperties: 1` (cả bundled OpenAPI và desktop-bridge.bundled); example có dữ liệu |

## Mức Thấp

- Chương05: heading "Contract readiness" bỏ hậu tố v2.1; "browser" → "renderer/client"; message lỗi qua catalog theo code.
- Chương22: tham chiếu DEC2-09 → DEC2-15 cho IPC limits; ghi rủi ro IdP dev P1 vs DEC2-04 P2.
- Chương14: language vi mặc định, en optional.
- `validate_package.py`: đọc/ghi UTF-8 tường minh, report ghi LF để hash manifest ổn định trên Windows.
- `planning/wbs.md`: ghi chú 10 task gate ngoài traceability và 6 task W2-P0-API-* readiness.

## Chưa làm trong lần này

- Chưa thêm enrollDevice/rotateDeviceCredential/revokeDevice/listDevices và token schema vào operation-catalog/OpenAPI (giữ 69 operation); thuộc task C của R2-DESKTOP-02 và R2-WRITE-02.
- Chưa sửa UI v6 (`reference/baseline-ui.html` giữ nguyên byte theo nguyên tắc gói); khoảng trống UI so với spec ghi ở review, dùng khi port sang React.
- Validator giữ `RefResolver` (deprecated, chạy đúng với jsonschema 4.x đã pin).

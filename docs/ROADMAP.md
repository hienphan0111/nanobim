# NanoBIM — Kế hoạch hoàn thiện

> Cập nhật 19/10/2026. Nguồn: PRD `docs/prd` (WBS 404 task, ước tính 704–1424 ngày công), trạng thái repo sau PR #171. File này là kế hoạch điều phối; chi tiết từng task nằm trong `docs/prd/planning/wbs.json`, contract trong `docs/prd/contracts`.

## Hiện trạng

| Thành phần | Trạng thái |
|---|---|
| Desktop client (Electron main + React renderer, 22 package TS) | Đã làm phần không phụ thuộc backend: dispatcher/bridge, OIDC, SSE relay, export, updater, đóng gói; trang dự án, issue, tài liệu, lịch sử, family, thông báo, thiết bị, license, offline. 2017 test |
| Backend Python (FastAPI, PostgreSQL, object store, job worker) | Chưa có |
| Agent C# (.NET 8, named pipe, SQLite) | Chưa có |
| Revit add-in | Chưa có |
| Hạ tầng (Keycloak, hosting, update server, code signing) | Chưa có |

Client đang chờ: BE-GAP-01…10 (chương 23), contract W2-…-C, frame agent pipe. Issue bị chặn: #78, #83, #85, #86, #91, #92, #126, #172.

## Ai làm gì

| Việc | Factory tự làm | Cần người |
|---|---|---|
| TypeScript client | Có | Duyệt PR |
| Backend Python (API, domain, job, engine) | Có, sau khi mở rộng factory (giai đoạn 0) | Duyệt PR; SME duyệt phương pháp tính |
| Agent C# phần logic thuần (.NET 8, chạy trên Linux) | Có, sau khi thêm .NET SDK vào image | Duyệt PR |
| Named pipe Windows, peer verify, DPAPI | Viết code + unit test | Chạy thử trên Windows |
| Revit add-in | Viết code biên dịch được (reference assemblies) | REV chạy PoC trên Revit thật (DEC2-01) |
| Quyết định DEC2, golden fixture SME, dữ liệu, chứng chỉ ký, hosting, pilot | Không | PO/TL/SME/OPS |

## Giai đoạn 0 — Chuẩn bị (1–2 tuần)

1. Chốt bố cục repo: monorepo `apps/desktop`, `apps/backend` (Python), `agent/` (C#), dùng chung `docs/prd/contracts`.
2. Mở rộng factory (sửa `.sandcastle/`, cần người duyệt):
   - Image: Python 3.12 + venv/uv, PostgreSQL server cho integration test, .NET 8 SDK; rebuild `npm run factory:image`.
   - Gate theo đường dẫn thay đổi: `npm run typecheck/test` (TS), `ruff`, `mypy --strict`, `pytest` (Python), `dotnet build`/`dotnet test` (C#).
   - `CODING_STANDARDS.md` thêm phần Python và C#; prompt implement/review nêu stack theo thư mục.
   - Doctor kiểm Python, Postgres, dotnet.
   - Tự dọn thư mục worktree sót (lỗi lặp lại ở #96, #143, #154, #160, #164, #165, #170).
3. Sinh contract cho Python và C# từ JSON Schema (WBS W2-P0-API-*), kèm test drift: schema là authority, model sinh ra không được đổi nghĩa.
4. Dev environment: `docker compose` (PostgreSQL, RustFS — object store tương thích S3, Keycloak realm mẫu) chạy trên máy dev, không trong sandbox.
5. Quyết định cần trước giai đoạn 1: DEC2-16 (hosting dev/pilot), DEC2-01 (Revit lane thật).

## Giai đoạn 1 — Nền backend (P1, ~2–4 tuần)

- FastAPI skeleton: config, health, logging, error envelope `common.json#/$defs/error`, Alembic.
- Xác thực JWT Keycloak (DEC2-04), tenant/membership, RBAC theo capability.
- Hạ tầng dùng chung: Idempotency-Key store (cùng key cùng body → kết quả cũ, khác body → 409), ETag/If-Match (428/409), keyset pagination opaque (limit 1–100, cursor sai → 422), audit.
- Job runner bền: job row + outbox cùng transaction, lease/fencing token, retry có giới hạn (chương 23).
- Kiểm tra: contract test mọi response theo schema; quy ước trong bảng "Quy ước client đã implement" của chương 23.

## Giai đoạn 2 — Cộng tác dự án (P2, ~4–8 tuần) → chạy app thật lần đầu

- Khóa contract trước: BE-GAP-01, 04, 05, 06, 08 và operation thiết bị.
- API: projects, members, issues (transition authority ở server), notifications, documents, upload/quarantine/finalize (job), references, source download (signed URL), SSE events có replay cursor, audit, devices, entitlements, settings + provider credential (BE-GAP-02, DEC2-08).
- Mốc **E2E #1**: desktop client đăng nhập Keycloak thật, chạy các trang hiện có với backend. Sửa lỗi tích hợp (factory làm issue theo bug report).
- Client mở khóa: trang cài đặt/AI provider, upload tài liệu, tổng quan, sửa/lưu trữ/sao chép dự án, duyệt reference.

## Giai đoạn 3 — Agent C# và đọc Revit (P1/P3, song song giai đoạn 2)

- Khóa frame request/reply của agent pipe (desktop-bridge `local.*`), schema hello/ack đã có.
- Agent: pipe server + peer verify, SQLite draft/cache (namespace user/tenant/project), device credential vault; main forward `local.*`.
- Add-in: context, snapshot, model binding (UNBOUND…STALE), lane Revit theo DEC2-01; PoC trên Revit thật do REV xác nhận.
- Client mở khóa: #126 (enroll/rotate/revoke), #172 (nút thu hồi), trạng thái kết nối Revit, draft autosave, ma trận tương thích #85.

## Giai đoạn 4 — Review mô hình và QTO đọc (P3)

- Backend: check runs/findings, QTO runs/rows/export (BE-GAP-03, 07), stale/diff run (#91, W2-MODEL-06-C), page manifest (BE-GAP-10).
- Client: trang finding, bảng QTO, export lọc/toàn run (#86), panel job, trình xem PDF (cần DEC2-15).

## Giai đoạn 5 — Kiến thức và AI (P4)

- Provider gateway backend (anthropic/openai/openai_compatible, credentialRefs, egress allowlist, budget), knowledge ingest/retrieval, tools/skills; chat P4.
- SME/DATA chuẩn bị nguồn tri thức; QA đánh giá chất lượng trả lời.

## Giai đoạn 6 — Tính toán và parameter patch (P5)

- Engine tính toán Python (pin methodVersion, units, rounding; 20 golden + 10 edge mỗi method, SME duyệt).
- ChangeSet/plan hash (#78), approval token (DEC2-19), execute qua agent/add-in với receipt và reconcile; dependency graph (#92).

## Giai đoạn 7 — CAD, Family, QA nâng cao (P6)

- CAD import, transform có phiên bản (#83, DEC2-09), family QA, review candidates. Phần lớn là REV + DATA + SME.

## Giai đoạn 8 — Hardening và pilot (P7)

- `npm run make` ra installer, code signing, update server, cấu hình updater.
- SLO/RPO/RTO (DEC2-10), license thật (DEC2-18) và chặn theo module, backup/restore, diagnostics.
- Pilot với người dùng thật; Gate P7.

W1 (web Next.js) và E1 (mở rộng tùy chọn) để sau P7, không nằm trong kế hoạch này.

## Quyết định còn mở và hạn chót

| Quyết định | Cần trước | Người quyết |
|---|---|---|
| Bố cục repo (monorepo hay tách) | Giai đoạn 0 | TL |
| DEC2-16 hosting | Giai đoạn 1 | BE+OPS |
| DEC2-01 Revit lane | Giai đoạn 3 | REV+PO |
| DEC2-15 PDF viewer | Giai đoạn 4 | FE+QA |
| DEC2-09 ngân sách hiệu năng, dung sai | Giai đoạn 7 | QA+SME+REV |
| DEC2-10 SLO, DEC2-18 license | Giai đoạn 8 | OPS+PO, PO+BE |

## Cách chạy với factory

Mỗi giai đoạn: intake theo chương PRD liên quan → đối chiếu → gắn nhãn `f<N>-…` → `/factory auto` từng feature → duyệt PR. Contract thay đổi luôn là issue riêng, PR riêng, chạy `validate_package.py`.

# MẠCH BIM — Đặc tả sản phẩm và kế hoạch triển khai v2.2

Bộ spec viết lại từ UI `mach-bim-document-review.html`, phiên bản tài liệu UI 6, và đối chiếu toàn bộ danh mục 75 yêu cầu của spec v1.1. Đây là baseline **đề xuất để giao việc và nghiệm thu từng lát cắt**, không phải xác nhận Revit/AI/backend đã hoạt động thật.

## Cách sử dụng

1. Đọc `01` để phân biệt hiện trạng UI và phạm vi cần xây; đọc `02` để chốt quyền và sản phẩm.
2. Đội kỹ thuật đọc `03–06` để thống nhất kiến trúc, dữ liệu, API và Revit.
3. Chọn một giai đoạn trong `15`; lấy task từ `planning/wbs.csv`, test từ `planning/test-cases.csv`, liên hệ qua `traceability.csv`.
4. Mỗi task bắt đầu bằng contract + fixture + tiêu chí hoàn thành, sau đó implement và test; không ghép tất cả module mới kiểm thử cuối kỳ.
5. Dùng `17` cho acceptance/integration; lưu evidence theo mẫu trong `templates/`.
6. Chỉ nâng trạng thái task thành ACCEPTED khi có PR/build/test/fixture hash và reviewer. Toàn bộ task sản phẩm trong gói này bắt đầu là NOT_STARTED.

## Cấu trúc gói

| Thư mục / file | Nội dung |
|---|---|
| `docs/00–23` | Đặc tả, kiến trúc, workflow, kế hoạch, nghiệm thu và migration |
| `planning/requirements.json` | 110 yêu cầu có tiêu chí positive/negative |
| `planning/wbs.csv`, `wbs.md` | Công việc nhỏ, owner, dependency, đầu ra, test, ước lượng sơ bộ |
| `planning/test-cases.csv` | Các ca positive/negative và integration được thiết kế, chưa chạy trên sản phẩm |
| `planning/traceability.csv` | Requirement → task → test → phase |
| `planning/legacy-map.csv` | Đối chiếu đủ 75 REQ cũ; không tái sử dụng ID cũ cho nghĩa mới |
| `contracts/openapi.yaml` | REST control-plane baseline cho vertical slices, kèm operation catalog |
| `contracts/schemas/` | JSON Schema cho payload cốt lõi; không phải toàn bộ ORM/database |
| `contracts/examples/` | Ví dụ synthetic dùng kiểm tra contract |
| `diagrams/` | SVG đọc offline và Mermaid có thể sửa; không phải screenshot của sản phẩm thật |
| `reference/baseline-ui.html` | UI nguồn được giữ nguyên, làm fixture tham chiếu |
| `validation/` | Báo cáo kiểm tra tính nhất quán của **tài liệu** |
| `index.html` | Bản đọc offline, tìm kiếm theo chương và sơ đồ, không cần CDN |

## Quy ước

- MUST/“phải”: điều kiện nghiệm thu. SHOULD/“nên”: cần lý do khi không làm. PROPOSED: cần quyết định ở gate. TBD có owner và gate chặn, không được hiểu là đã chốt.
- `R2-*` là yêu cầu mới; `W2-*` là task; `TC2-*` là test; `INT2-*` là tình huống tích hợp; `ADR2-*` là quyết định; `DEC2-*` là điểm cần chốt.
- `P0–P7` là gate desktop/backend/Revit; `W1` là web hoãn lại; `E1` là gói mở rộng tùy chọn. Không phải lịch cam kết.
- Mỗi số liệu hiệu năng/giới hạn triển khai là mục tiêu đề xuất hoặc ràng buộc đã nêu nguồn; không coi mock là benchmark.
- Nội dung kỹ thuật tiêu chuẩn thiết kế do kỹ sư có thẩm quyền và nguồn được phép sử dụng xác nhận. Các hệ số mẫu của UI không phải tiêu chuẩn áp dụng.

## Những thay đổi quan trọng so với v1.1

Đưa shared service cho giao việc thật, tài liệu dự án và quyền thành viên lên P2. P1 tập trung đọc Revit và nền tảng, chưa mở thao tác ghi model. Ghi parameter chỉ mở sau gate P5; placement ở P6. Desktop dùng Electron + React/TypeScript; backend Python/FastAPI. Cộng tác P2 diễn ra qua desktop. Web Next.js được hoãn sang W1 sau desktop release gate. Các phần rủi ro cao của spec cũ — scope, units, approval hash, transaction, receipt, recovery và source provenance — được giữ và chi tiết hóa.

Khả năng đọc offline và giao việc nhiều người là hai chế độ khác nhau: local cache hỗ trợ xem/draft, nhưng dữ liệu cộng tác có một shared authority. Đổi “tài khoản mẫu” trong HTML không phải hệ thống đăng nhập.

## Lịch sử: bản sửa theo review v2.1 — 15/10/2026

-  Chuyển report động REVIEW-04 sangP5, thêm dependency Worksheet; DOC-05 ởP2 chỉ static asset/calcRunId=null.
- 368 tasks:9 parent implementation tách45subtasks;17 task SME-owned có ngày công riêng;9 task contract/PoC ởP0. AcceptanceC/V theo named contract/error/fixture, reviewer độc lập.
- 220 test designs, gồm22 integration cases; TC2 early phases và write có inputs/numbered steps. Tất cả product tests NOT_RUN.
- 69 operation IDs trong catalog;47 priority P1–P3 có schema,78schema files. Có shared/local bundled OpenAPI và bundled MCP để tải offline.
- Receipt ExtensibleStorage/DataStorage, whole-batch worksharing rejection, exact adapterBuildHash, geometry scope/estimate guards.
- HTML có3 lựa chọn in:22chương; kèm summary9phase; kèm danh mục đầy đủ368task/220test. Catalog in không bị giới hạn bởi phân trang hoặc bộ lọc màn hình.

Đối chiếu từng ý review ở review/resolution.md. Thay đổi số lượng là thay đổi kế hoạch, không phải báo cáo khối lượng implementation đã hoàn thành.

## Chốt công nghệ v2.2
Electron + React/TypeScript/Vite; FastAPI/Python backend và Python job worker; C#/.NET local agent/add-in; PostgreSQL/shared object store và SQLite local. Stack đã được người dùng chọn ngày15/10/2026. Tài liệu22–23 quy định process boundaries, IPC, auth, packaging, job leases và Next.js W1.
Bản này giữ nguyên UI nguồn và 99 requirement cũ, bổ sung requirements/task/test có traceability. Spec version2.2 không tự nâng Revit wire contract2.1. Review v2.1 vẫn giữ ở review/resolution.md; delta Electron ở review/electron-decision-v2.2.md.

## Tổng hợp hiện hành v2.2

110 yêu cầu; 404 task; 247 thiết kế test; 24 chương; 10 sơ đồ. 384 task desktop/backend/Revit, 7 task W1 deferred và 13 task E1 optional. Tất cả product tasks NOT_STARTED và tests NOT_RUN.

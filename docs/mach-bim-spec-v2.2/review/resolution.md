# Đối chiếu review → Spec v2.1

Ngày cập nhật: **15/10/2026**. Nguồn: `yeu_cau_chinh_sua_mach_bim_spec_v2_0.md`, giữ nguyên trong thư mục review. Các mục dưới đây là thay đổi của **tài liệu và kế hoạch**; không xác nhận phần mềm/Revit đã được triển khai.

| Ý review | Cách xử lý v2.1 | Nơi kiểm tra |
|---|---|---|
| 1a — Report tính toán ở sai phase | REVIEW-04, task C/I/V và TC2-P/N chuyển P5; C phụ thuộc DESIGN-04-V. P3 chỉ review report tĩnh. | docs09/10/15/19; requirements, WBS, tests, traceability |
| 1b — Document registry P2 phụ thuộc CalculationRun | DOC-05 chỉ static drawing/PDF/HTML, calcRunId=null; khác null trước P5 bị CAPABILITY_NOT_ENABLED. P5 mới kiểm FK/provenance động. | docs04/05/10; document-create/design-document schemas; DOC-05 tests |
| 2a — Implementation task quá lớn | 9 parent-I được thay bằng45 subtasks độc lập: queue4, identity5, geometry6, calculation5, atomic write5, reconcile5, parser5, placement5, diff5. | wbs.csv/json/md; task-migration.csv |
| 2b — Acceptance C/V giống nhau | 99C và99V có acceptance riêng, contractName/errorCode/fixture scenario; kiểm uniqueness và named fixture bằng validator. | work-contracts.json; WBS; validation/report |
| 2c — Steps TC2 thiếu cụ thể | TC2 có inputData/fixtureId và bước thao tác; 82 ca thuộc P0/P1/P2/WRITE P5 được gate kiểm đủ1–2–3, không chép must. Bổ sung INT2-17…22. | test-cases.csv/json; docs17 |
| 3a — QA+QA | CORE-02-V owner TL+SME+QA; SETTINGS-06-V owner PO+TL+SME. Thêm cột reviewer và rule reviewerUserId khác implementerUserId. | wbs.csv; docs16 |
| 3b — Thiếu effort SME |17 task SME-owned, có effort riêng: inputs, calculation30cases, equipment, model rules/geometry, OCR/XLSX, RAG60, CAD controls và3extensions. Không chỉ gắn SME vào gate. | WBS task-Sxx; phase-summary; docs10/11/13/16 |
| 4a — API priority P1–P3 thiếu schema |69 operation IDs có phase/boundary;47 P1–P3 đều SCHEMA_BASELINE. Có9 task P0, trong đó6 task early-contract readiness và3 technical PoC. | shared/local OpenAPI; operation-catalog.csv; docs05/15 |
| 4b — HTML tải OpenAPI bị thiếu refs | Nhúng openapi.bundled.yaml, local-openapi.bundled.yaml, mcp-tools.bundled.json và contracts-complete.zip chứa đủ78schemas/77examples. Bundle không có external $ref. | HTML #files; contracts/ |
| 5a — Receipt storage chưa rõ | ExtensibleStorage Entity schema GUID cố định, DataStorage riêng mỗi operation, cùng Transaction; fields/types/2KiB mỗi receipt/1.000 receipts/2MiB tổng, archive/prune có approval, SQLite đối chiếu2chiều. | ADR2-09; docs06; operation-receipt-v1.json; WRITE subtasks/INT2-18/20 |
| 5b — Worksharing checkout | OwnedByOtherUser, UpdatedInCentral/DeletedInCentral chặn nguyên batch; blocker UniqueId/owner; không mass checkout/skip/auto Reload Latest. Cached state không bảo đảm editability, race phải rollback. | docs06/13; WRITE-03; INT2-20 |
| 5c — Worker/adapter lệch build | Updater yêu cầu người dùng lưu/đóng Revit trước replace DLL; không kill process. Exact adapterBuildHash mismatch → RESTART_REVIT_REQUIRED, capability locked. | docs03/06/14/18; CORE-08/REVIT-01; handshake schema/INT2-19 |
| 5d — Geometry/QTO scope quá rộng | Default View/Level/System/Selection; ALL_MODEL phải estimate solids/connectors, có TTL/scope/epoch/policy và admission limits. Không estimate/unknown/stale thì block trước full geometry extraction. | docs09/13/17; MODEL-05/QTO-03; geometry schemas/INT2-21 |
| 5e — In thiếu phụ lục |3 lựa chọn:22chương; kèm summary9phase; kèm danh mục đầy đủ368task/220test và chỗ ký. Không lấy30rows phân trang hoặc filter hiện tại. | HTML print selector; INT2-22; reader DOM report |
| 6 — Chạy lại kiểm tra chéo | Validate traceability/DAG/phase, CSV↔JSON, legacy75, schemas/examples với Draft2020-12, OpenAPI3.1, malformed payloads và HTML downloads/navigation/print. | validation/report.json; reader-dom-report.json |

## Phạm vi kỹ thuật cần tiếp tục chứng minh

- 368 task và220 test designs đều giữ NOT_STARTED/NOT_RUN. Những lần kiểm tra schema/reader của bộ spec không được dùng làm evidence app/Revit production.
-  Các dự tính≤5ngày/task là ROM sau khi tách, chưa phải số ngày thực đo. Forecast vượt5ngày phải tách tiếp trước sprint; SME effort đã tính riêng, không cộng hai lần.
-  API/DataStorage concepts đối chiếu tài liệu Autodesk; exact Revit lane, GUID/AddInId/access strategy và rollback/Undo/worksharing vẫn phải PoC ởP0 và live gate phù hợp.
- 17 API giai đoạn sau vẫn DESIGN_CATALOG_ONLY; không thuộc nhóm P1–P3. Runtime capability chỉ bật sau gate riêng.
-  Bản ZIP v2.0 đầu vào thiếu phần kết archive. Đã khôi phục116 file theo SHA-256 của manifest đã lưu trong archive, không có mismatch; bản v2.1 đóng gói lại và kiểm CRC/manifest đầy đủ.

## Checklist nghiệm thu bản sửa tài liệu

-  [x] Phase/dependency của REVIEW-04 và DOC-05 đã chỉnh.
-  [x] Task kỹ thuật lớn đã tách; C/V acceptance riêng và test steps cụ thể.
-  [x] Owner QA+QA đã sửa; có task/ngày công SME riêng.
-  [x] API P1–P3 đủ schema; HTML có bundles và toàn bộ schema ZIP.
-  [x] Receipt/worksharing/build skew/geometry/print đã quy định rõ.
-  [x] Kiểm tra chéo và reader checks được chạy; xem báo cáo PASS và phạm vi giới hạn kèm gói.

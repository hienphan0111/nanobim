# MẠCH BIM — Spec v2.2 · Electron

Mở `index.html` để đọc offline, tìm nội dung, xem 10 sơ đồ và lọc WBS/test theo phạm vi hoặc phase.

**Đã chốt:** Electron + React/TypeScript/Vite desktop Windows; Python/FastAPI backend và job worker; C#/.NET local agent và Revit add-in. Next.js/TypeScript web ở W1, sau desktop.

- 24 chương, 110 yêu cầu, 404 task và 247 thiết kế kiểm thử.
- 384 task desktop/backend/Revit; 7 task web W1 deferred; 13 task E1 optional.
- 87 JSON schemas, 86 synthetic examples, 63 typed desktop bridge methods.
- WBS CSV/JSON, dependency DAG, owner/reviewer, ROM và traceability trong `planning/`.
- 10 sơ đồ SVG offline và Mermaid có thể sửa trong `diagrams/`.
- Chương22: Electron/IPC/auth/viewer/release; chương23: Python/backend/jobs/web deferred.
- `review/electron-decision-v2.2.md`: quyết định và delta. Review v2.1 được giữ riêng để đối chiếu lịch sử.
- `reference/baseline-ui.html`: UI tham chiếu giữ nguyên byte.

API REST `/v2` và wire Revit `contractVersion: 2.1` giữ nguyên; số phiên bản tài liệu2.2 không tự đổi phiên bản giao thức. Local OpenAPI là projection DTO/development; production Electron dùng named pipe có xác thực tới agent.

## Kiểm tra và giới hạn

Báo cáo `validation/report.json` kiểm tính nhất quán, dependency, schema/example, scope và IPC. `validation/reader-dom-report.json` kiểm menu, tìm/lọc, tệp tải offline và lựa chọn nội dung in bằng DOM. Đây không phải Windows/Revit integration hoặc kiểm render PDF in trên browser.

Cài các dependency trong `validation/requirements.txt`, chạy `python validation/validate_package.py`. Reader checker cần Node và package `jsdom`, chạy `node validation/check-reader.cjs`.

Task sản phẩm **NOT_STARTED**, test sản phẩm **NOT_RUN**. Runtime exact pins, hardware/RAM budget, Revit lane, identity provider, signing/feed và hosting còn phải khóa tại gate P0 tương ứng. Chưa có benchmark Electron hoặc nghiệm thu Revit production.

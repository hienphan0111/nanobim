> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 01 — UI baseline, khoảng trống và phạm vi

## Nguồn đầu vào

- UI: `mach-bim-document-review.html`, Library version 6, 624.987 byte; SHA-256 ghi trong `manifest.json`. Đây là nguồn chức năng và bố cục chính.
- Spec v1.1: 75 REQ, 58 task, 75 nhóm AT; dùng để giữ ràng buộc Revit/kiến thức/giao dịch và review resolutions. Tên “Spec v1.3” trong iframe Tools & Skills là nhãn prototype, không phải bằng chứng có một baseline spec 1.3 đầy đủ.
- Kiểm tra trước đó: DOM/event tests cho UI và MCP giả lập. Chưa có chạy thực tế trên Windows/Revit, AI provider thật hoặc QA hình ảnh trình duyệt. Spec không chuyển trạng thái những kiểm tra mock thành nghiệm thu sản phẩm.

## Mỗi trang phải đi tới đâu

| UI / route | Hiện tại | Production cần có | Gate chính |
|---|---|---|---|
| Dự án `project` | Model registry local; MCP client với bridge contract v1; tab tài liệu | Binding bền vững, registry chia sẻ, trạng thái thiết bị/session; file version store | P1–P3 |
| Tổng quan `overview` | Số đếm từ local data | Queries theo membership, trạng thái thật, unread/overdue đúng timezone | P2 |
| Kiểm tra mô hình `model-check` | Hai panel, chat hướng dẫn, findings mẫu | Snapshot/rule runner/job, evidence, coverage và AI có kiểm soát | P3/P4 |
| Review hồ sơ `design-review` | Hai panel, chat hướng dẫn; results từ issue records; sơ đồ mẫu | PDF/report viewer, page anchors, OCR/AI proposal, sheet mapping tường minh | P3/P4 |
| Issues `issues` | State machine, role giả lập, ảnh/vị trí, notification local | Auth thật, concurrency, outbox, media store và focus trên máy assignee | P2/P3 |
| CAD → BIM `cad-bim` | 4 bước và 4 candidates mẫu, không placement | Parser support matrix, transform, candidate QA, placement plan/executor | P6 |
| Thiết kế `design/{discipline}/{topic}` | 12 bảng sơ bộ, autosave, report snapshot, chat mô phỏng | Method validated, units, basis, equipment selection, proposals và patch có duyệt | P5 |
| QTO `qto` | Bảng 6 dòng và export CSV minh họa | Snapshot quantities, membership, exclusions/coverage, approved profile | P3/P6 |
| Kho kiến thức `knowledge` | PDF/video/XLSX cards/anchors mẫu | Ingestion, review, index, ACL retrieval, citation resolver | P4 |
| Tools & Skills `tools-skills/*` | Registry/control workflows mẫu trong iframe | Registry thật, readiness, version pin, skill authoring/publish/runtime | P4 |
| Family `families` | Catalog/type/search, preview và trạng thái mẫu | File/hash/type/connector/host QA, version compatibility và CAD binding | P3/P6 |
| Lịch sử `history` | Local events | Append-only authorized audit query/export | P2/P7 |
| Quản lý dự án `project-management` | Cards/table, member/owner/archive/duplicate | Shared project service và lifecycle bảo toàn quan hệ | P2 |
| Cấu hình dự án `project-settings` | Metadata/BEP/rounding mẫu | Versioned effective project policy, design mode và basis | P2 |
| Cài đặt `app-settings` | 7 trang, test provider giả lập | Secrets references, health tests thật, permissions, budgets, diagnostics | P2/P4/P7 |

## Các phân biệt bắt buộc trong thiết kế

| Dễ bị nhầm | Nghĩa đúng |
|---|---|
| MCP connected / file connected | Bridge sống chưa đủ; phải biết Revit ready, document open và binding khớp |
| Hồ sơ kết nối / model kết nối | File PDF hoặc report không tự liên kết sheet chỉ vì model có cùng tên |
| Tài liệu dự án / Knowledge | Tài liệu áp dụng là record theo project; ingestion/index/publish tri thức là vòng đời khác |
| Kết quả kiểm tra / issue | Finding của run bất biến; issue là công việc có trách nhiệm và lịch sử riêng |
| Tool published / enabled / ready | Phát hành, ghim bật trong dự án và đủ điều kiện chạy là ba trạng thái độc lập |
| Tính xong / được duyệt | Numeric output phải có basis/method/golden evidence trước approval |
| Commit / Save / Sync | Thay đổi trong session Revit không chứng minh đã lưu file hoặc central |
| Không có issue / hồ sơ đạt | Không ghi nhận issue không chứng minh đã kiểm tra đầy đủ |

## Phạm vi đề xuất

MVP cộng tác P2: project + standards/BIM references + hồ sơ registry + issue lifecycle + ảnh upload + giao/nhận việc thật. MVP review Revit P3: tự kiểm tra connection, snapshot, parameter checks, capture/focus, viewer, review manual và QTO cơ bản. AI xuất hiện P4 sau dữ liệu và quyền; không là dependency bắt buộc để tạo issue hay đọc bảng.

P5 chỉ áp dụng thông số đã duyệt lên phần tử host có sẵn. P6 mới tạo placement có giới hạn. Tự thiết kế đầy đủ mọi hệ MEP, tự chốt tiêu chuẩn, tự ký hồ sơ, cloud mở Revit trên máy bất kỳ, chạy arbitrary scripts và bảo đảm tuân thủ mọi tiêu chuẩn không thuộc baseline.

`E1` giữ các hướng spec cũ: tạo views/sheets/tags/schedules, routing và sinh family. Mặc định disabled; cần task, fixture, performance và gate riêng trước công bố.

## Phạm vi phát hành v2.2
Tất cả routes trong bảng trên được triển khai trong Electron desktop trước. P2 là cộng tác giữa các desktop qua backend, không phải website. Next.js và browser-to-device relay thuộc W1, deferred; không chặn desktop P0–P7. PDF/table/IPC PoC kiểm chứng Electron ở P0; đầy đủ viewer P3, worksheet P5. UI HTML hiện tại là baseline tham chiếu, không phải bản production chỉ cần bọc Electron.

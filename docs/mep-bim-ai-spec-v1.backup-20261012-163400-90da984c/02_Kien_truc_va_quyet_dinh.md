# 02 — Kiến trúc hệ thống và quyết định kỹ thuật

> Phiên bản 1.0 · 11/10/2026 · Đặc tả đề xuất, chưa phải bản thiết kế đã được chủ sản phẩm phê duyệt.
> Điều hướng: [Mục lục](00_README.md) · [Dữ liệu](03_Mo_hinh_du_lieu.md) · [Revit](04_Revit_Addin_va_UI.md) · [Tool/API](05_Tool_API_MCP.md)

## 1. Mục đích và ranh giới

Xây một nền tảng dùng được từ một máy Revit, sau đó mở rộng nhiều người dùng. Lõi nghiệp vụ không phụ thuộc LLM, MCP hoặc một nhà cung cấp tìm kiếm. UI bằng nút bấm và UI hội thoại sử dụng cùng hợp đồng công cụ.

Các yêu cầu liên quan: REQ-006, REQ-012, REQ-013, REQ-017, REQ-019, REQ-021, REQ-037, REQ-038, REQ-058, REQ-070.

## 2. Kiến trúc triển khai đề xuất

```mermaid
flowchart TB
    subgraph PC["Máy Windows của kỹ sư"]
        UI["Revit Add-in và giao diện"]
        A["Revit Adapter"]
        M["Tài liệu Revit đang mở"]
        W["Local Worker"]
        L["Dữ liệu cục bộ và hàng đợi"]
        UI --> W
        W --> A
        A --> M
        W --> L
    end
    subgraph SV["Dịch vụ dùng chung khi mở rộng"]
        API["Application Service"]
        DB["Dữ liệu có phân quyền"]
        K["Tìm kiếm kiến thức"]
        API --> DB
        API --> K
    end
    W --> API
    W --> AI["AI Provider Gateway"]
    API --> AI
```

G1 dùng một tenant cục bộ, một người vận hành, không cần máy chủ chia sẻ. G2 thêm kho kiến thức và dịch vụ AI được cho phép. G3 thêm agent/MCP. G6 mới cam kết vận hành đa khách hàng. Không coi SQLite dùng chung qua thư mục mạng là giải pháp nhiều người dùng.

## 3. Thành phần và quyền sở hữu

| Mã | Thành phần | Trách nhiệm | Tuyệt đối không đảm nhận |
|---|---|---|---|
| CMP-01 | Add-in UI | Chọn phạm vi, xem bảng, duyệt thay đổi, định vị phần tử | Gọi mô hình AI trực tiếp trong Transaction |
| CMP-02 | Revit Adapter | Đọc/ghi API, đơn vị, sự kiện, giao dịch, kết quả thực tế | Quyết định phương án thiết kế hoặc chạy mã do AI sinh |
| CMP-03 | Local Worker | Kết nối, danh mục tool, workflow, lưu job, xử lý ngoài Revit | Giữ đối tượng Document/Element để dùng từ thread khác |
| CMP-04 | Domain Core | Quy tắc, phép tính, QTO, kiểm tra dữ liệu, chuẩn hóa | Tham chiếu RevitAPI hoặc SDK LLM trong logic nghiệp vụ |
| CMP-05 | Knowledge Service | Nhập liệu, phiên bản, duyệt, truy hồi, dẫn nguồn | Cấp quyền ghi mô hình dựa vào văn bản tài liệu |
| CMP-06 | Provider Gateway | Chọn model đã duyệt, timeout, hạn mức, đo chi phí | Âm thầm chuyển nhà cung cấp hoặc gửi dữ liệu ngoài chính sách |
| CMP-07 | MCP Facade | Công bố tool/resource/prompt, chuyển đổi giao thức | Viết lại logic nghiệp vụ riêng cho từng host |
| CMP-08 | Shared Service | Tài khoản, dự án, tenant, cấu hình, entitlement | Tự giả định máy Revit đang mở hoặc được quyền chỉnh sửa |
| CMP-09 | Observability | Nhật ký, metric, cảnh báo, gói hỗ trợ | Ghi toàn bộ tài liệu, khóa API hoặc hội thoại nhạy cảm mặc định |

## 4. Quyết định kiến trúc

| ADR | Quyết định đề xuất | Lý do | Điều kiện chốt / bằng chứng |
|---|---|---|---|
| ADR-01 | C#/.NET cho Add-in và Worker; WPF cho UI đầu tiên | Tận dụng Revit API và hạn chế số nền tảng | G0: thử cài đúng Revit mục tiêu; Revit 2025/.NET 8 là cấu hình tham chiếu, chưa xác nhận máy thực tế |
| ADR-02 | Một codebase có module tách biệt; triển khai Worker riêng | Xử lý tài liệu không khóa Revit | Test mất Worker không làm Revit thoát |
| ADR-03 | Named pipe theo Windows user cho IPC cục bộ | Không mở cổng mạng Revit mặc định | ACL đúng user; handshake phiên và nonce; client khác user bị từ chối |
| ADR-04 | SQLite cho G1; PostgreSQL cho Shared Service từ G6 | Dễ triển khai nhỏ, có đường mở rộng | Bộ migration + kiểm thử khôi phục; mọi bảng nghiệp vụ có tenant_id |
| ADR-05 | File gốc bất biến theo hash; chỉ mục tìm kiếm có thể xây lại | Giữ nguồn và phiên bản độc lập với công nghệ search | Xóa/rebuild chỉ mục không làm mất nội dung hay quyền |
| ADR-06 | RAG và workflow trước fine-tuning | Nội dung thường đổi và cần dẫn nguồn | Chỉ mở nghiên cứu fine-tuning nếu đánh giá chứng minh cần thiết |
| ADR-07 | Một agent điều phối, tool bị giới hạn | Giảm vòng lặp và dễ truy vết | Agent không thể tự đăng ký tool mới hoặc bỏ qua policy |
| ADR-08 | MCP là adapter có version pin | Tái sử dụng công cụ, tránh khóa logic vào giao thức | T-030 khóa phiên bản SDK/protocol được test; không hứa tương thích mọi host |
| ADR-09 | ChangeSet bất biến; duyệt gắn hash; ghi atomic có giới hạn | Chống sửa sai phạm vi và kết quả dở dang | AT-015 đến AT-021 |
| ADR-10 | Receipt tối thiểu trong Revit cùng Transaction | Đối chiếu crash sau commit, trước ghi DB | PoC khả thi trên phiên bản Revit đã chốt; nếu thất bại phải sửa ADR trước mở ghi |
| ADR-11 | Python là worker tùy chọn cho xử lý tài liệu/CAD | Có thể tận dụng thư viện chuyên môn | Không đưa Python vào G1 nếu chưa có chức năng cần; hợp đồng giữ trung lập |
| ADR-12 | CAD parser chọn bằng benchmark và quyền phân phối | DWG/DXF, block/xref có giới hạn khác nhau | G5 chỉ tuyên bố hỗ trợ loại file/parser đã được nghiệm thu |

Nguồn kỹ thuật: [S01–S05 và S07–S10](15_Nguon_tham_khao.md). Các ADR là quyết định của sản phẩm, không phải yêu cầu của Autodesk.

## 5. Luồng đọc

1. Xác thực user, tenant, project và DocumentBinding.
2. Chốt ScopeSpec, không ngầm đổi sang toàn mô hình nếu selection trống.
3. Revit Adapter lấy snapshot dữ liệu trong API context hợp lệ.
4. Nếu đọc nhiều lượt, ghi epoch trước/sau. Epoch đổi giữa chừng thì hủy snapshot không nhất quán và đề nghị đọc lại; không ghép thành một snapshot hợp lệ.
5. Worker nhận DTO thuần: identifier, giá trị, unit, provenance. Không nhận đối tượng API sống.
6. Domain Core chạy rule hoặc QTO trên snapshot.
7. UI hiển thị kết quả, thời điểm chụp và dấu hiệu stale nếu mô hình đã thay đổi.

Đọc theo lựa chọn ban đầu không tự mở rộng phạm vi vì phát hiện kết nối sang phần tử khác. Phần tử liên quan chỉ xuất hiện dưới dạng tham chiếu; nếu cần xử lý phải chốt ScopeSpec mới.

## 6. Luồng ghi và nhất quán

Preview tạo ChangeSet gồm giá trị trước/sau, danh sách tác động, hash, rule version, document/session/epoch và tác động metadata. Duyệt tạo ApprovalRecord. Adapter kiểm tra lại toàn bộ điều kiện ngay trước thực thi; quyền phải được kiểm tra ở máy chủ/worker và tại adapter, không tin cờ do LLM truyền vào.

G1: tối đa 500 phần tử và 2.000 ô parameter trong một ChangeSet; đây là giới hạn đề xuất phải benchmark G0/G1. Quá giới hạn: trả `SCOPE_TOO_LARGE`, đưa đề nghị chia lô; mỗi lô là một ChangeSet có ranh giới atomic riêng. Không tự chia trong lúc ghi.

Một Transaction ngắn thực hiện thay đổi và ghi receipt metadata tối thiểu. Chỉ báo thành công sau trạng thái commit cuối cùng và đọc kiểm tra. Không giữ Transaction/TransactionGroup qua thời gian chờ mạng, người dùng hoặc nhiều vòng External Event.

Không có giao dịch phân tán atomic giữa RVT, SQLite/PostgreSQL và file xuất. Dùng nhật ký ý định, receipt và đối chiếu kết quả. Xuất file là một job riêng; file tạm chỉ được đổi thành bản chính khi hoàn tất.

## 7. Receipt và phục hồi

Receipt nằm trong vùng metadata ứng dụng của model, được liệt kê trong preview là tác động bổ sung. Tối thiểu: operation_id, plan_hash, tool_version, model_uid, timestamp, affected_element_refs, after_digest. Không lưu khóa, nội dung hội thoại hoặc tài liệu trong RVT.

| Điểm lỗi | Trạng thái | Cách xử lý |
|---|---|---|
| Trước khi mở Transaction | Failed/cancelled, model chưa đổi | Sửa lỗi; preview mới nếu điều kiện đã đổi |
| Lỗi một phần tử trong Transaction | Rollback toàn ChangeSet | Xác nhận không có phần tử nào giữ thay đổi |
| Commit xong nhưng Worker chưa nhận ACK | NEEDS_RECONCILIATION | Đọc receipt và đối chiếu các giá trị; không tự gọi ghi lần hai |
| Có receipt, postconditions khớp | Recovered success | Ghi một sự kiện khôi phục, trả lại cùng kết quả logic |
| Không đủ bằng chứng đã/ chưa ghi | NEEDS_RECONCILIATION | Khóa replay; kỹ sư kiểm tra và lập job mới |
| User Undo sau success | Sự kiện REVERTED_BY_USER | Làm stale kết quả phụ thuộc; job cũ không được tự chạy lại |
| Đóng Revit chưa Save | Thay đổi có thể chưa lưu | Báo `persisted=false/unknown`; không tuyên bố dữ liệu đã lưu vào file/central |

Receipt không thay thế backup, Save hoặc Synchronize with Central. G1 không tự Save/Sync/Relinquish, không xóa receipt âm thầm. Dọn metadata là chức năng quản trị riêng cần chính sách dung lượng.

## 8. Quy tắc offline và suy giảm chức năng

- Offline: tool đọc/kiểm tra/gán thông tin/QTO đã cài và cấu hình cache đã duyệt vẫn hoạt động theo quyền cục bộ.
- Không có AI: tab hội thoại báo không khả dụng; nút công cụ vẫn dùng được.
- Worker mất kết nối: Revit vẫn hoạt động, các tool của ứng dụng tạm ngừng và hiển thị reconnect/recovery; không có đường ghi dự phòng bỏ qua policy. Sau kết nối lại phải đối chiếu job chưa rõ kết quả trước nhận ghi mới.
- Không có kho kiến thức: không tạo citation giả hoặc lấy kiến thức model thay cho nguồn dự án mà không gắn rõ trạng thái.
- Hết hạn quyền được cache: cho phép đọc theo policy; chặn ghi mới, vẫn cho đọc báo cáo và xử lý job đang đối chiếu.
- Mất mạng không lặp vô hạn. Retry tối đa 2 lần cho đọc idempotent có lỗi tạm thời; ghi chỉ đối chiếu trạng thái.

## 9. Cấu trúc module dự kiến

Các module logic: Addin.UI, Adapter.Revit, Contracts, Domain.Core, Worker, Knowledge, Agent, MCP, Shared.Service, Test.Fixtures. Đây là tên phân vùng trách nhiệm, không yêu cầu tạo microservice tương ứng.

Hướng phụ thuộc: UI/Adapter/Worker phụ thuộc Contracts; Domain.Core phụ thuộc Contracts và thư viện tính cần thiết; Contracts không tham chiếu Revit, database hoặc model AI. Mọi dependency có version pin và danh mục giấy phép trước phát hành.

## 10. Điều kiện hoàn thành kiến trúc

- Có ADR được duyệt cho các lựa chọn G0, sơ đồ thành phần và ranh giới dữ liệu.
- PoC đọc/ghi trên bản sao model, kết quả xác minh bằng Revit thực tế.
- Chứng minh mất Worker, request trùng, Undo và crash sau commit không gây ghi lại ngoài ý muốn.
- Tất cả giới hạn của adapter được biểu diễn thành capability và lỗi, không chỉ ghi trong README.

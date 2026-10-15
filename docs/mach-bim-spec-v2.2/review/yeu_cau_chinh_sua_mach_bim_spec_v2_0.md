# Yêu Cầu Chỉnh Sửa Đặc Tả Kỹ Thuật & Kế Hoạch Triển Khai MẠCH BIM Spec v2.0

**Tài liệu đối chiếu:** `mach-bim-spec-v2.0.html` (Baseline đề xuất v2.0 · 14/10/2026)  
**Phạm vi rà soát:** 22 chương đặc tả (`c00–c21`) và 8 tệp dữ liệu đính kèm (`wbs.csv`, `test-cases.csv`, `traceability.csv`, `legacy-map.csv`, `requirements.json`, `openapi.yaml`, `operation-catalog.csv`, `mcp-tools.json`)  
**Mục đích:** Chuẩn hóa thứ tự phụ thuộc giữa các Phase, hoàn thiện hợp đồng tích hợp (`OpenAPI`/`JSON Schema`), tách nhỏ công việc (`WBS`) sát nỗ lực thực tế và bổ sung cơ chế kỹ thuật Revit trước khi chốt Gate `P0`.

## 1. Thứ Tự Phụ Thuộc Giữa Các Phase Đang Bị Lệch Ở Luồng Báo Cáo Tính Toán Kỹ Thuật

Các yêu cầu liên quan đến xuất và duyệt báo cáo từ kết quả tính toán (`CalculationRun`, `Worksheet`) đang được xếp vào `P2` và `P3`, trong khi toàn bộ phân hệ tính toán kỹ thuật lại nằm ở `P5`.

| Mã tham chiếu | Hiện trạng trong Spec v2.0 | Mâu thuẫn / Hệ quả thực tế | Yêu cầu chỉnh sửa cụ thể |
| :--- | :--- | :--- | :--- |
| `R2-REVIEW-04`, `W2-REVIEW-04-C/I/V`, `TC2-REVIEW-04-P/N` | Xếp ở **Gate P3**, chỉ phụ thuộc `W2-GATE-P2` và `W2-REVIEW-01-V`. Yêu cầu kiểm thử: *"Mở report dùng đúng số đã tính ở thời điểm tạo. Sửa worksheet sau đó không thay số trên report cũ."* | Không thể thực hiện và nghiệm thu `W2-REVIEW-04-V` ở `P3` vì `Worksheet` (`R2-DESIGN-04`) và `CalculationRun` (`R2-DESIGN-03`) đến **Gate P5** mới được xây dựng. Bản thân ca tích hợp `INT2-12` kiểm thử `R2-REVIEW-04` cũng đang đặt ở `P5`. | Chuyển `R2-REVIEW-04` (cùng `W2-REVIEW-04-C/I/V` và `TC2-REVIEW-04-P/N`) sang **Gate P5**, bổ sung phụ thuộc vào `W2-DESIGN-04-V`. Nếu cần giữ viewer báo cáo ở `P3`, phải tách riêng yêu cầu xem snapshot HTML/PDF tĩnh không phụ thuộc `Worksheet`. |
| `R2-DOC-05`, `W2-DOC-05-C/I/V` | Xếp ở **Gate P2** với mô tả: *"registry hỗ trợ bản vẽ, PDF và report từ calculation run"*. | Ở `P2` chưa có thực thể `CalculationRun` thực tế để liên kết khóa ngoại và kiểm tra provenance. | Sửa phạm vi `R2-DOC-05` ở `P2` thành: hỗ trợ bản vẽ, PDF và schema chờ sẵn (`nullable calcRunId`) cho report; phần nghiệm thu liên kết động từ `CalculationRun` chuyển sang `P5`. |

## 2. Bảng Phân Rã Công Việc (WBS) Và Ca Kiểm Thử Đang Sinh Tự Động Theo Mẫu Đồng Nhất

Trong 306 task của `wbs.csv` và 214 ca kiểm thử của `test-cases.csv`, có 297 task (`99 × 3` task `-C`, `-I`, `-V`) và 198 ca kiểm thử (`99 × 2` ca `-P`, `-N`) được sinh tự động bằng script nối chuỗi từ `requirements.json`, dẫn đến độ mịn chưa đủ để giao việc thực tế.

* **Điều kiện nghiệm thu (`acceptance`) bị trùng lặp 100% ở các task `-C` và `-V`**:
  * Toàn bộ 99 task `W2-*-C` đều ghi chung một câu: *"Schema/state/error + fixture positive/negative được owner kỹ thuật review."*
  * Toàn bộ 99 task `W2-*-V` đều ghi chung một câu: *"Chạy actual behavior, ghi build/fixture/result; cả positive và negative đạt, reviewer độc lập."*
* **Ước lượng nỗ lực (ROM) đánh đồng các bài toán khó với màn hình CRUD cơ bản**:
  * Mọi task `-C` và `-V` đều cố định `1–2 ngày`; mọi task `-I` đều cố định `2–4 ngày` hoặc `2–5 ngày`.
  * Các bài toán kỹ thuật phức tạp có rủi ro cao đang bị gán vỏn vẹn `2–5 ngày` cho phần triển khai (`-I`), bao gồm:
    * `W2-REVIT-02-I`: Hàng đợi `ExternalEvent`, quản lý ngữ cảnh API hợp lệ, timeout/cancel và tuần tự hóa mutation.
    * `W2-REVIT-03-I`: Định danh bền vững (`Stable Identity Resolver`) qua Cloud/Central/Standalone và xử lý phân nhánh `Save As` / bản sao.
    * `W2-MODEL-05-I`: Kiểm tra va chạm hình học 3D (`Broad-phase` / `Narrow-phase`) và đồ thị kết nối (`Physical`/`Logical Connector`).
    * `W2-DESIGN-03-I`: Động cơ tính toán kỹ thuật tất định (`Formula DAG`), kiểm soát đơn vị và đối chiếu bộ 20 golden + 10 edge cases.
    * `W2-WRITE-03-I` & `W2-WRITE-04-I`: Giao dịch ghi Revit atomic kèm `OperationReceipt` và cơ chế đối chiếu phục hồi (`Reconciliation`) sau khi mất ACK/crash.
    * `W2-CAD-01-I`, `W2-CAD-04-I`, `W2-CAD-05-I`: Parser DWG/DXF trong sandbox, đặt phần tử theo lô (`Placement`) và so sánh khác biệt 3 chiều (`3-way CAD-to-Revit Diff`).
* **Nội dung `steps` của 198 ca `TC2-*` chưa phải kịch bản kiểm thử từng bước**: Cột `steps` chỉ chép lại chuỗi văn bản của trường `must` trong `requirements.json` cộng thêm câu mẫu *"Chuẩn bị điều kiện hợp lệ"* hoặc *"Tạo điều kiện lỗi/biên cụ thể nêu ở expected"*, chưa đạt mức chi tiết cụ thể như 16 ca tích hợp `INT2-01..16`.

**Yêu cầu chỉnh sửa đối với đơn vị soạn Spec:**
1. Tách nhỏ các task `-I` có độ phức tạp cao nêu trên thành các sub-task độc lập để không có task nào vượt quá ngưỡng 5 ngày thực tế (đúng quy tắc tại Chương `16`).
2. Viết cụ thể điều kiện nghiệm thu (`acceptance`) cho từng task `-C` và `-V` gắn với tên schema, mã lỗi và tên bộ fixture (`F-SYN`, `F-DOC`, `F-RVT`, `F-CALC`, `F-CAD`, `F-KB`, `F-OPS`).
3. Viết rõ dữ liệu đầu vào, các bước thao tác cụ thể và đầu ra kỳ vọng cho các ca kiểm thử `TC2-*` thuộc nhóm `P0`, `P1`, `P2` và nhóm ghi model `P5`, tương đương mức chi tiết của `INT2-01..16`.

## 3. Phân Công Vai Trò Trong WBS Bị Lỗi Tự Duyệt (`QA+QA`) Và Bỏ Sót Khối Lượng Công Việc Của Chuyên Gia Kỹ Thuật (`SME`)

| Vấn đề | Vị trí trong tệp đính kèm | Mô tả chi tiết | Yêu cầu chỉnh sửa cụ thể |
| :--- | :--- | :--- | :--- |
| **Lỗi gán owner `QA+QA` do nối chuỗi tự động** | `wbs.csv`: `W2-CORE-02-V` (`P0`) và `W2-SETTINGS-06-V` (`P7`) | Script tạo WBS ghép `"QA+" + req.owner`. Khi `req.owner` là `QA`, cột `owner` của task kiểm thử biến thành `QA+QA`, vi phạm nguyên tắc tại Chương `16`: *"Acceptance thêm reviewer khác implementer"*. | Đổi owner của `W2-CORE-02-V` thành `TL+SME+QA`; đổi owner của `W2-SETTINGS-06-V` thành `PO+TL+SME`. |
| **Bỏ sót hoàn toàn công việc của `SME` ở các task thực thi** | `wbs.csv` (toàn bộ 297 task `-C/-I/-V`) và Chương `10`, `11`, `13`, `16` | Chương `10`, `11`, `13` yêu cầu `SME` lập độc lập `≥20 golden + 10 edge cases` cho mỗi phương pháp tính (`R2-DESIGN-03`), xây dựng bộ `60 câu hỏi đánh giá RAG` (`R2-KB-05`), duyệt dung sai tọa độ CAD (`R2-CAD-02`) và ký nghiệm thu kỹ thuật. Tuy nhiên trong `wbs.csv`, `SME` chỉ xuất hiện ở 9 dòng `W2-GATE-*`, không đứng tên bất kỳ task xây dựng fixture (`-C`) hay nghiệm thu (`-V`) nào. | Đưa `SME` vào đồng sở hữu hoặc tạo task riêng cho `SME` ở các hạng mục: `R2-DESIGN-02/03/06`, `R2-MODEL-02/05`, `R2-KB-02/04/05`, `R2-CAD-02`, `R2-EXT-01/02/03` để tính đúng ngày công chuẩn bị bộ dữ liệu chuẩn (Golden Dataset). |

## 4. Hợp Đồng Tích Hợp (`openapi.yaml`, `operation-catalog.csv`, `mcp-tools.json`) Chưa Khớp Thứ Tự Ưu Tiên Giai Đoạn P1–P2 Và Thiếu Tệp Schema Con

* **Độ lệch giữa thứ tự triển khai (`P1–P3`) và danh mục API có schema (`SCHEMA_BASELINE`)**:
  * Trong 56 operation tại `operation-catalog.csv`, chỉ có **11 operation** có định nghĩa trong `openapi.yaml` (`SCHEMA_BASELINE`), còn **45 operation** chỉ mới dừng ở tên đường dẫn (`DESIGN_CATALOG_ONLY`).
  * Đáng chú ý, các API của giai đoạn muộn (`P5` như `calculate`, `approveChange`, `executeChange`) đã có trong `openapi.yaml`, trong khi các API bắt buộc phải có ngay ở `P1–P2` để dựng ứng dụng và cộng tác lại đang ở trạng thái `DESIGN_CATALOG_ONLY`, bao gồm:
    * Quản lý dự án & thành viên: `listProjects`, `createProject`, `updateProject`, `manageMembers`, `publishProjectConfig`.
    * Đăng ký model & tài liệu: `listModels`, `bindModel`, `createUploadIntent`, `finalizeUpload`, `listReferences`, `approveReference`, `listDocuments`.
    * Truy vấn xử lý công việc: `listIssues`, `addIssueComment`, `getNotifications`, `ackNotification`, `getEvents`.
* **Đứt gãy tham chiếu `$ref` khi dùng gói HTML độc lập**:
  * Tệp `openapi.yaml` và `mcp-tools.json` nhúng trong mục `#files` của bản HTML đang tham chiếu tương đối tới 23 tệp ngoại vi (`./schemas/error.json`, `./schemas/issue.json`, `./schemas/context-request.json`, v.v.).
  * Vì 23 tệp `./schemas/*.json` này không được nhúng trong mục tải xuống của `mach-bim-spec-v2.0.html`, các công cụ sinh mã (OpenAPI Generator, Swagger Validator) sẽ báo lỗi không phân giải được `$ref` khi tải `openapi.yaml` trực tiếp từ trang HTML.

**Yêu cầu chỉnh sửa đối với đơn vị soạn Spec:**
1. Hoàn thiện đầy đủ đặc tả `OpenAPI` (`SCHEMA_BASELINE`) cho toàn bộ nhóm API thuộc **Gate P1, P2 và P3** trước khi đóng Gate `P0`.
2. Đính kèm trọn bộ 23 tệp `schemas/*.json` (hoặc xuất thêm một bản `openapi.bundled.yaml` đã gộp inline toàn bộ `components/schemas`) vào danh sách tệp tải xuống ở mục `#files` của trang HTML.

## 5. Các Chi Tiết Kỹ Thuật Revit/BIM Và Vận Hành Cần Quy Định Tường Minh

Để tránh việc đội phát triển tự suy diễn trong quá trình code, đề nghị bổ sung rõ các quy định kỹ thuật sau vào Chương `03`, `06`, `10` và `18`:

| Chủ đề kỹ thuật | Chương liên quan | Khoảng trống hiện tại | Nội dung yêu cầu bổ sung vào Spec |
| :--- | :--- | :--- | :--- |
| **Cơ chế lưu `OperationReceipt` trong cùng Revit Transaction** | Chương `03` (`ADR2-09`), Chương `06` (`R2-WRITE-03`), Chương `18` (`DEC2-03`) | Spec yêu cầu ghi `OperationReceipt` trong cùng `Transaction` của Revit để khi rollback hoặc `Undo`, receipt tự động mất hiệu lực theo. Tuy nhiên Spec chưa chỉ định lưu bằng cơ chế nào của Revit API. | Quy định rõ cơ chế lưu `OperationReceipt` vào `ExtensibleStorage` trên một phần tử `DataStorage` chuyên biệt của MẠCH BIM trong mô hình RVT (nêu rõ cấu trúc `Schema` GUID, giới hạn số lượng receipt giữ lại và cơ chế đối chiếu hai chiều với journal SQLite tại `LocalWorker`). |
| **Xử lý khóa phần tử (`Worksharing Checkout / Ownership`) khi ghi theo lô** | Chương `06` (`R2-WRITE-03`, `R2-WRITE-05`), Chương `13` (`R2-CAD-04`) | Spec yêu cầu kiểm tra `editability/worksharing` trước khi mở transaction nhưng chưa quy định hành vi khi gặp phần tử đang bị người dùng khác chiếm quyền (`Owned by another user`) hoặc cần `Reload Latest`. | Quy định rõ: ở bước `Revalidate` trước khi mở `Transaction`, nếu bất kỳ phần tử mục tiêu nào trong lô có `CheckoutStatus` thuộc người dùng khác hoặc `ModelUpdatesStatus` yêu cầu đồng bộ Central, hệ thống phải từ chối toàn bộ lô (`REJECTED` với danh sách `UniqueId` và tên người đang giữ), không tự động gọi `CheckoutElements` hàng loạt hoặc bỏ qua phần tử bị khóa. |
| **Đồng bộ phiên bản giữa `LocalWorker` và `RevitAdapter`** | Chương `03`, Chương `06` (`R2-REVIT-01`), Chương `14` (`R2-CORE-08`) | Tiến trình `Revit.exe` khóa cứng các tệp `.dll` của add-in khi đang mở, dễ dẫn đến tình trạng `LocalWorker` đã cập nhật lên bản mới nhưng `RevitAdapter` trong phiên Revit đang mở vẫn chạy bản cũ. | Bổ sung vào `R2-CORE-08` và `R2-REVIT-01`: (1) Bộ cài đặt/cập nhật phải kiểm tra và yêu cầu đóng `Revit.exe` trước khi ghi đè add-in; (2) Bước handshake giữa `LocalWorker` và `RevitAdapter` phải kiểm tra khớp `adapterBuildHash`, nếu lệch phải báo trạng thái `RESTART_REVIT_REQUIRED`. |
| **Hiệu năng trích xuất hình học cho kiểm tra va chạm và QTO nâng cao** | Chương `09` (`R2-MODEL-05`), Chương `13` (`R2-QTO-03`), Chương `17` | Ngân sách hiệu năng ở Chương `17` mới dừng ở mức ghi chú *"DEC2-09 khóa budget"* cho mô hình 50.000 phần tử, chưa nêu giới hạn phạm vi mặc định khi chạy kiểm tra hình học. | Quy định rõ ở `R2-MODEL-05` và `R2-QTO-03`: kiểm tra hình học/connectivity bắt buộc giới hạn theo `View` / `Level` / `System` / `Selection` ở lần chạy mặc định; không cho phép quét `ALL_MODEL` đối với tác vụ hình học 3D nếu chưa qua bước ước lượng số lượng solid/connector. |
| **Chế độ in tài liệu (`@media print`) của bản đọc HTML** | Giao diện `mach-bim-spec-v2.0.html` (`#planning`, `#files`) | Nút *"In 22 chương"* đang dùng CSS `@media print` ẩn hoàn toàn `#planning` và `#files`. | Bổ sung tùy chọn in kèm bảng danh mục WBS/Test Cases hoặc phụ lục tóm tắt theo Phase để phục vụ ký biên bản nghiệm thu bản cứng/PDF. |

## 6. Danh Sách Kiểm Tra Nghiệm Thu Bản Sửa Spec (Checklist Cho Đơn Vị Soạn Thảo)

Đề nghị đơn vị soạn thảo cập nhật và bàn giao lại gói **Spec v2.1** khi đáp ứng đầy đủ 6 tiêu chí sau:

- [ ] Đã điều chỉnh phase và dependency của `R2-REVIEW-04` và `R2-DOC-05` khớp với lộ trình xây dựng `Worksheet` / `CalculationRun` ở `P5`.
- [ ] Đã tách nhỏ các task `-I` phức tạp trong `wbs.csv` (đảm bảo không có task kỹ thuật lõi nào bị gộp chung ở mức 2–5 ngày) và viết điều kiện nghiệm thu riêng cho từng task `-C`, `-V`.
- [ ] Đã sửa lỗi owner `QA+QA` tại `W2-CORE-02-V`, `W2-SETTINGS-06-V` và bổ sung đầy đủ vai trò/ngày công của `SME` vào các task chuẩn bị bộ dữ liệu chuẩn (`Golden Dataset`).
- [ ] Đã bổ sung đầy đủ schema vào `openapi.yaml` cho toàn bộ API thuộc giai đoạn `P1`, `P2`, `P3` và nhúng kèm 23 tệp `schemas/*.json` vào bản HTML.
- [ ] Đã mô tả rõ thiết kế kỹ thuật cho `ExtensibleStorage OperationReceipt`, quy tắc xử lý `Worksharing Checkout` và cơ chế kiểm tra khớp phiên bản `LocalWorker ↔ RevitAdapter`.
- [ ] Đã chạy lại công cụ kiểm tra tính nhất quán (`validation/`) đảm bảo 0 lỗi tham chiếu giữa văn bản 22 chương, `requirements.json`, `wbs.csv`, `test-cases.csv`, `traceability.csv` và `openapi.yaml`.

# 99 — Đánh giá bộ đặc tả MEP-BIM-AI v1.0

> Ngày đánh giá: 12/10/2026 · Đối tượng: `docs/mep-bim-ai-spec-v1/` (16 file, v1.0 · 11/10/2026)
> Phạm vi: toàn diện — cơ chế truy vết, tính nhất quán nội bộ, khả thi kỹ thuật Revit, khoảng trống nghiệm thu và phạm vi sản phẩm.
> Tài liệu này là ý kiến review, không phải phần của đặc tả. Không sửa ý nghĩa REQ nào đã baseline.

## 1. Kết luận

Bộ spec này **đạt chất lượng tốt, và hiếm** ở chỗ phân biệt rõ ranh giới giữa "đã định nghĩa" và "đã đo". Rất ít tài liệu yêu cầu kiểu này ghi rõ `NOT_RUN không được tính PASS`, `chưa có kết quả đo`, và giữ nguyên từ `TARGET` thay vì biến thành cam kết. Cơ chế truy vết đã kiểm tra bằng máy và **không sai lệch một mục nào**.

Phía còn lại là khoảng trống phạm vi, không phải lỗi văn bản: **sản phẩm đã thiết kế có một mảng vận hành không có mặt trong spec này** (Skill Studio), và **một số mắt xích kỹ thuật đang hở** giữa G4 với G5, giữa ngưỡng batch và nghiệm thu G5. Năm mục dưới đây nên xử lý trước khi đóng bản baseline 1.0.

Mức sẵn sàng đề xuất: **đủ để giao G0**, chưa đủ để giao G1 cho đến khi P1-02 và P1-03 có câu trả lời bằng văn bản.

## 2. Những điểm bộ spec làm tốt

Cần nói rõ trước khi chỉ ra phần cần sửa, vì đây là nền để quyết định có nên bỏ thời gian vào v1.1 hay sang thẳng v2.

Bốn điều kiện ghi model — preview bất biến gắn `plan_hash`, approval gắn hash + hạn + policy, ghi atomic all-or-nothing, receipt cùng Transaction — được mô tả chặt và có cơ chế lỗi riêng (`NEEDS_RECONCILIATION`, `OUTCOME_UNKNOWN`) thay vì dùng chung một trạng thái "thất bại". Phần lớn spec kỹ thuật Revit trên thị trường dừng ở mức "dùng Transaction và Undo"; mức này đã đi tới ranh giới crash-recovery và thực sự có thể kiểm thử.

Tinh thần chống bịa số thể hiện đồng đều: `null` khác `0`, `INFERRED` được duyệt vẫn là `INFERRED`, `ModelBinding` không lấy đường dẫn file làm định danh, CAD handle không làm khóa toàn hệ thống, sơ đồ điện logic không bị báo lỗi vì thiếu ống vật lý. Đây là những chỗ dễ sai nhất khi triển khai và file đã khoá sẵn.

Mỗi gate có cột "Điều kiện không được thông qua" viết bằng hành vi quan sát được, không phải bằng cảm tính — ví dụ G1 chặn nếu "bất kỳ critical write failure". Bộ `error code` ở file 05 có đủ cột *hành động* và *retry tự động?*, đúng thứ giúp phân biệt lỗi người dùng với lỗi phần mềm khi đọc telemetry.

## 3. Kiểm tra cơ chế — kết quả

Đã chạy đối chiếu máy trên toàn bộ 16 file.

| Hạng mục | Kết quả |
|---|---|
| REQ trong file 01 ↔ REQ trong ma trận 13 | 73 ↔ 73, khớp 1‑1, không thừa không thiếu |
| AT trong file 12 ↔ AT trong ma trận 13 | 73 ↔ 73, khớp hoàn toàn |
| Task trong file 11 | 54; 48 được nối trong ma trận, 6 task fixture/gate cố ý để ngoài (xem P2-02) |
| Định danh nhất quán | 28 TOOL, 12 UI, 12 ADR, 9 CMP, 18 DEC, 54 D‑xx, ~41 FIX |
| Ngưỡng số khớp giữa các file | CAD 200 + 30 ngoại lệ; QTO 12/5/3/2/4; method 20 golden + 10 edge — xác nhận giống nhau ở file 08, 09, 12 |
| Mermaid | 4 sơ đồ, cú pháp hợp lệ, nội dung chữ dạng bảng vẫn đầy đủ nếu trình đọc không render |

Số liệu quảng cáo trong README ("73 yêu cầu, 54 nhiệm vụ, 73 nhóm ca nghiệm thu") là **chính xác**. Đây là điểm hiếm — nhiều bộ spec quên cập nhật số tổng sau khi thêm/bớt mục.

## 4. Cần sửa trước khi đóng baseline 1.0 (P1)

### P1-01 — Không có bất kỳ mảng soạn thảo nào cho chuyên gia

**Bằng chứng.** Từ "skill" xuất hiện **0 lần** trong cả 16 file. Toàn bộ spec coi ProcedureCard, CalculationMethod và ExecutableRule là *thứ được tạo ra và được duyệt* — nhưng không có task nào, không có màn hình nào, không có AT nào cho việc **tạo ra** chúng. File 06 mục 3 vẽ pipeline có bước "ProcedureCard và Rule đề xuất → Duyệt và kiểm thử nghiệp vụ", nhưng bước đó nằm trong T-022/T-026, tức là AI đề xuất, chuyên gia duyệt bằng… công cụ nào thì spec không nói.

**Tác động.** Đây là khoảng trống lớn nhất trong tài liệu. Sản phẩm đã có thiết kế UX cho một màn hình huấn luyện kỹ năng (Skill Studio: hội thoại → AI hỏi lại → workflow → sinh skill + tool, có nhật ký lỗi và đề xuất của AI). Spec này không chứa dấu vết. Hệ quả nếu để nguyên: ở G2 và G4, mọi ProcedureCard/Method/Rule đều phải được kỹ sư **soạn tay trong editor mã hoặc file cấu hình**, tức là phần tốn công nhất của cả dự án lọt ra khỏi sản phẩm và nằm ở khoảng trống giữa spec và sản phẩm.

**Đề xuất.** Thêm một phần riêng (ví dụ `16_Skill_va_Soan_thao.md`) mô tả: mô hình Skill/ProcedureCard như một thực thể có version và trạng thái (`DRAFT → REVIEW_REQUIRED → APPROVED → PUBLISHED`), vòng đời publish, quan hệ với tool registry, và màn hình soạn thảo. Thêm `UI-13` vào bảng UI ở file 04, một nhóm task ở G2 (hoặc G4 nếu để sau), và ít nhất một AT cho vòng đỏi sửa–duyệt–regression. Nếu quyết định cố ý không đưa vào v1.0 thì phải ghi rõ vào file 14 dưới dạng một DEC mở, để không ai hiểu nhầm là đã bỏ sót.

### P1-02 — G4 tuyên bố dựng model nhưng không có công cụ nào cho phép

**Bằng chứng.** Workflow `WF-DES-01` file 07 mục 2, bước **D08 "Dựng/cập nhật"** ghi rõ đầu ra là *"Model mapping, receipts"* với cơ chế preview → approve → apply. Nhưng file 05 mục 4 đặt `TOOL-20 model.plan_placement` ở **G5**, và ghi rõ executor của `TOOL-07` ở G1 *"chỉ PARAMETER_PATCH và metadata"*; `PLACEMENT` bị `UNSUPPORTED_CAPABILITY` cho tới khi chặng tương ứng nghiệm thu. Biểu đồ phụ thuộc ở file 11 cho thấy G4 chỉ phụ thuộc G3, **không phụ thuộc G5**. Trong 28 tool không có công cụ nào tạo hệ thống MEP.

**Tác động.** Đến G4, người dùng thiết kế được một công trình rồi không dựng được công trình đó vào Revit. Hoặc G4 phải ngầm phụ thuộc G5 (làm ngược với sơ đồ phụ thuộc), hoặc D08 phải được giới hạn lại thành "gán thông tin cho model có sẵn". Cả hai đều cần nói ra, hiện tại spec để người đọc tự suy.

**Đề xuất.** Chọn một trong ba và ghi vào file 07 mục 2 cùng file 11 mục 2: (a) đổi D08 thành *"Gán thông tin thiết kế vào model có sẵn"* và ghi rõ G4 không tạo hình học; (b) cho G4 phụ thuộc một lát cắt placement tối giản; (c) dời một phần placement capability về trước G4. Với (a) thì cần sửa thêm cột "Đầu ra" của D08 và mục tiêu nghiệm thu G4.

### P1-03 — Ngưỡng batch G1 xung đột với tiêu chí nghiệm thu G5

**Bằng chứng.** File 02 mục 6 đặt giới hạn **"G1: tối đa 500 phần tử và 2.000 ô parameter trong một ChangeSet"**. Nghiệm thu G5 (`AT-050`, file 12 và file 08 mục 10) yêu cầu **duyệt và apply 200 candidate**. Một thiết bị MEP đặt vào Revit dễ mang 10–15 tham số typed; 200 × 15 = 3.000 ô, vượt ngưỡng.

Không có tài liệu nào nói giới hạn này có được nới ở G5 hay không — file 05 không nhắc lại, file 08 không nhắc, `DEC` nào cũng không.

**Tác động.** Nguy cơ rất cụ thể: nghiệm thu chính thức của G5 sẽ trả `SCOPE_TOO_LARGE` ngay trên bộ chính. Đây là loại mâu thuẫn chỉ lộ ra khi đội đã code xong phần placement, tức là rất tốn công để phát hiện.

**Đề xuất.** Chốt rõ giới hạn theo chặng (có thể giữ 500/2.000 cho parameter patch, và đặt hạn riêng cho `PLACEMENT` với con số riêng), và thêm một dòng vào file 02 mục 6 nói giới hạn nào áp cho ChangeSet loại nào. Nếu giữ nguyên 2.000 ô thì AT-050 phải chia lô rõ ràng và câu "Placement của danh sách đã duyệt" ở file 08 mục 10 phải nói là theo lô.

### P1-04 — Bảng hiệu năng bỏ sót đúng những thao tác đắt nhất

**Bằng chứng.** File 12 mục 4 có 8 dòng: phản hồi UI, đọc snapshot, validate, preview, apply, retrieval, trả lời RAG, restore. **Không có** mục tiêu cho: QTO (tool lõi của G1), kiểm tra hình học/clash, đồ thị connectivity, đọc/parse CAD, áp dụng placement, và ingestion PDF/OCR/video.

Đây không phải thiếu sót hình thức. Kiểm tra hình học dựa trên Revit Geometry API nặng và chậm hơn hẳn đọc thuộc tính; QTO trên model vài chục nghìn phần tử cũng không rẻ. Ba chặng G2, G5 đều phụ thuộc các thao tác này mà không có một con số nào để biết khi nào coi là "chậm không chấp nhận được".

**Đề xuất.** Bổ sung tối thiểu 4 dòng vào bảng file 12 mục 4, để cùng bộ workload FIX-PERF-A/FIX-GEOM-A/FIX-QTO-A sẵn có: QTO trên profile cỡ lớn, clash trên cặp solid/mesh, connectivity trên đồ thị, và thời gian parse CAD theo loại file trong support matrix. Số để trống chờ `DEC-13` chốt cũng được — nhưng phải có dòng, để việc đo không bị quên.

### P1-05 — Chưa có chính sách hỗ trợ nhiều phiên bản Revit

**Bằng chứng.** "Revit 2025" xuất hiện 4 lần và không có phiên bản Revit nào khác trong toàn bộ 16 file. `ADR-01` chỉ nói Revit 2025/.NET 8 là *cấu hình tham chiếu*, và file 15 S01 cẩn thận nhắc *"không suy rằng một binary duy nhất chạy được mọi bản"*. Nhưng không tài liệu nào trả lời câu hỏi vận hành: v1.0 hỗ trợ mấy bản Revit?

`DEC-01` có ghi "cần inventory máy thực tế", nhưng inventory máy của một công ty không nói được sản phẩm sẽ hỗ trợ những gì.

**Tác động.** Với khách hàng Việt Nam, Revit 2021–2025 thường dùng song song. Nếu v1.0 chỉ chạy 2025 thì phạm vi thương mại G6 thu hẹp rất nhiều so với kỳ vọng; nếu khai là hỗ trợ nhiều bản thì cần chi phí build, test lane và support matrix riêng — đều chưa có task nào.

**Đề xuất.** Tách `DEC-01` thành hai câu hỏi: *target đầu tiên* (đã có) và *danh sách bản phải hỗ trợ tại G1 và tại G6*. Nếu chọn "nhiều bản", thêm task build matrix theo phiên bản Revit và một AT cho installer trên từng bản; nếu chọn "một bản tại G1, mở rộng dần", ghi rõ trong phạm vi G1 của file 01 để không ai hiểu nhầm.

### P1-06 — Tham chiếu chéo sai ở file 05 mục 5.5

**Bằng chứng.** Câu: *"XLSX là mở rộng khi **T-042** xác nhận mẫu cần thiết"*. Nhưng T-042 trong file 11 là *"Views/sheets/tags/schedules theo profile"* (gói DOC-REVIT-01, G5‑EXT) — không liên quan gì tới xuất file Excel. Không task nào trong 54 task sở hữu việc xuất XLSX: T-018 chỉ ghi "Export CSV/HTML/manifest".

**Tác động.** Nhỏ về kỹ thuật, nhưng là kiểu lỗi mà người đọc tin và mất thời gian truy vết; nó cũng cho thấy hiện tại **không có ai sở hữu** yêu cầu xuất XLSX, dù file 09 mục 6.3 và file 05 mục 5.5 đều nhắc tới nó như một khả năng thật.

**Đề xuất.** Sửa tham chiếu về T-018, hoặc tách một task nhỏ nếu XLSX thực sự được cam kết. Nếu XLSX không nằm trong cam kết, ghi rõ "không phải G1" ở cả hai chỗ.

## 5. Nên sửa (P2)

**P2-01 — Nguồn S12 không được trích ở đâu cả.** File 15 định nghĩa S12 *MEP Connectors*, nhưng tìm toàn bộ spec không có chỗ nào trích `[S12]`. Đáng tiếc nhất, vì connector là chủ đề lớn ở G5 (`REQ-008`, `REQ-054`, `AT-054`, `TOOL-22`). Nên trích S12 ở file 08 và file 09.

**P2-02 — Sáu task không xuất hiện trong ma trận truy vết.** T-004, T-005, T-006 (tạo fixture), T-027, T-037, T-044 (nghiệm thu gate) không có dòng nào ở file 13. Đây là đúng ý đồ — task fixture và gate không map 1‑1 với yêu cầu — nhưng ma trận trên giờ trông như thiếu sót. Nên thêm một ghi chú ngay đầu bảng: *"T-004…T-006 và T-027/T-037/T-044 là task tạo dữ liệu và nghiệm thu gate, cố ý không có REQ riêng."*

**P2-03 — Đánh số deliverable không theo thứ tự gate.** D-42 thuộc G5‑EXT nhưng đứng sau D-43 thuộc G5; T-029 đứng sau T-027 trong bảng G2. Về logic phụ thuộc thì đúng (file 11 mục 2 đã giải thích T-029 phải trước T-022), nhưng nhìn bảng rất dễ hiểu nhầm là thiếu task. Đánh lại số D-xx theo thứ tự gate sẽ gọn hơn nhiều.

**P2-04 — Nguyên tắc "một yêu cầu = một lần Hoàn tác" không có trong spec.** `TransactionGroup` chỉ xuất hiện đúng một lần, và ở dạng phủ định (file 02 mục 6: không giữ TransactionGroup qua thời gian chờ). Đây là một nguyên tắc thiết kế đã chốt, nên spec nên nói thẳng: ChangeSet tương ứng một nhóm có thể Undo một lần, và khi vượt giới hạn batch thì người dùng nhận nhiều nhóm — cần nói rõ để tránh kỳ vọng sai. Liên quan trực tiếp tới P1-03.

**P2-05 — Ngưỡng pilot 20 cặp nhiệm vụ.** 01 mục 7 và 11 mục 8 đều dùng "median giảm ≥25% trên ≥20 cặp". Với n = 20, khoảng tin cậy rất rộng; một kết quả 25% không có tính chất bằng chứng mạnh về mặt thống kê. Spec đã cẩn thận ghi "đây là giả thuyết cần đo", nên chỉ cần bổ sung một câu: kèm khoảng tin cậy hoặc IQR, và định nghĩa trước khi khoảng đủ rộng thì kết luận là "có xu hướng" chứ không phải "đạt".

**P2-06 — Bản trùng ở `docs/`.** File `00_README.md`, `11_Backlog_va_ke_hoach.md`, `12_Kiem_thu_Nghiem_thu.md` tồn tại ở cả `docs/` và trong thư mục con, hiện **giống hệt nhau**, cộng thêm `mep-bim-ai-spec-v1.zip`. Ba bản sao sẽ trôi dạt ngay lần sửa đầu tiên. Nên giữ một nguồn và xóa bản sao, hoặc ghi rõ bản nào là bản gốc.

**P2-07 — Bảng gate ở file 11 mục 3 không trích AT.** Cột "Bằng chứng đầu ra" liệt kê tài liệu, không liệt kê AT. Đường truy vết vẫn đóng qua cột "Chặng" ở file 13, nhưng thêm cột "AT bắt buộc" vào bảng gate sẽ cho người ký gate một danh sách kiểm tra cụ thể ngay tại chỗ.

**P2-08 — Thiếu AT cho quy tắc `INFERRED`.** File 03 mục 6 nêu rõ *"INFERRED đã được người duyệt không đổi thành EXTRACTED"* — đây là quy tắc quan trọng về trung thực dữ liệu. `AT-005` kiểm tra điều tương tự cho `USER_ENTERED`, nhưng không AT nào kiểm tra `INFERRED` sau khi duyệt. Nên bổ sung một subcase vào AT-005.

## 6. Đối chiếu với các nguyên tắc kiến trúc đã chốt

| Nguyên tắc | Thể hiện trong spec | Đánh giá |
|---|---|---|
| AI không sinh ra số; phép tính có công cụ xác định | `TOOL-15`, REQ-043, file 07 mục 5, "tổng hợp không để LLM tự cộng" | Giữ đầy đủ |
| Xem trước trước khi ghi; cổng duyệt ở tầng giao thức, không ở Agent | File 05 mục 7 tách approval khỏi tool catalog; file 04 mục 6 | Giữ đúng — điểm này làm nên |
| Một yêu cầu = một lần Hoàn tác | Không nêu; xem P2-04 | Cần bổ sung |
| Kiến thức phải có nguồn và kiểm tra hiệu lực | File 06 mục 5, citation theo revision, REQ-070 | Giữ đầy đủ |
| Thay thế từng phần được; MCP là bản lề | `ADR-06`, `ADR-07`, `ADR-08`, CMP-06 Provider Gateway | Giữ đầy đủ |

Cả 9 tầng kiến trúc đã chốt đều có mặt: CMP-01…CMP-09 trong file 02 bản đồ đúng với 9 tầng, và ranh giới "tầng công cụ không tham chiếu RevitAPI, lõi nghiệp vụ không tham chiếu SDK LLM" được ghi tường minh.

## 7. Task đề xuất bổ sung

| ID đề xuất | Nội dung | Chặng | Ghi chú |
|---|---|---|---|
| T-055 | Skill/ProcedureCard authoring surface + vòng đỏi publish | G2 | Chặn P1-01 |
| T-056 | Placement capability tối giản cho G4, hoặc sửa lại phạm vi D08 | G4 | Chặn P1-02 |
| T-057 | Ngân sách hiệu năng QTO / geometry / connectivity / CAD | G0 | Chặn P1-04 |
| T-058 | Support matrix Revit version + build/test lane | G0–G1 | Chặn P1-05 |
| T-059 | Export XLSX (nếu cam kết) | G1 | Chặn P1-06 |

Thêm task không bắt buộc phải thêm REQ mới — nhưng nếu chúng sinh ra hành vi quan sát được thì nên có AT riêng và một dòng trong ma trận 13, để cơ chế truy vết hiện đang rất tốt không bị bỏ qua.

## 8. Thứ tự nên làm

Trước hết chốt ba câu hỏi cần người quyết định, vì chúng quyết định phần còn lại: **G4 có dựng hình học không** (P1-02), **v1.0 hỗ trợ mấy bản Revit** (P1-05), và **Skill Studio có nằm trong phạm vi v1.0 hay không** (P1-01). Ba câu này chưa có câu trả lời thì các task G1 vẫn giao được, vì chúng nằm trước mấy điểm đó.

Sau đó sửa văn bản thuần trong một đợt: P1-03, P1-06 và toàn bộ P2 — tất cả đều là sửa cục bộ, không đụng ý nghĩa yêu cầu nào đã baseline, nên không cần tăng version nghiêm trọng.

Bổ sung P1-04 vào bảng hiệu năng thuộc loại có thể làm ngay, để lấp đầy bảng trước khi có số.

Cuối cùng mới tới P1-01 và P1-02, vì hai mục này cần quyết định phạm vi chứ không chỉ sửa câu chữ.
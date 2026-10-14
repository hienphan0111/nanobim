# 97 — Đánh giá lần 2: spec v1.1 sau xử lý review

> Ngày đánh giá: 12/10/2026 · Đối tượng: bản đã áp dụng tại `docs/mep-bim-ai-spec-v1/` (header 1.1 · 12/10/2026), đối chiếu với gói `docs/mep-bim-ai-spec-v1.1/` và review lần 1 (`99_Review_v1.md`).
> Cách kiểm: đọc file 16 và 98, chạy đối chiếu máy REQ/AT/T/dependency/link/manifest trên toàn bộ thư mục, đọc các đoạn sửa cho 6 P1 + 8 P2.
> Tài liệu này là ý kiến review, không phải phần của đặc tả.

## 1. Kết luận

**Sáu P1 và tám P2 đều đã được xử lý, không có mục nào bị bỏ sót.** Cơ chế truy vết giữ nguyên độ chính xác: 75 REQ ↔ 75 AT trong ma trận, 58/58 task có mặt hai chiều, không dependency treo, không chu trình, 19/19 file khớp hash manifest v1.1. Cách đặt ID mới (REQ/AT-074–075, T-055–058) đúng quy tắc đã tuyên bố — thêm mới thay vì dùng lại ID cũ — và lịch sử version trong README ghi đủ.

**Hai chỗ cần sửa trước khi ký baseline, cả hai đều nhỏ.** Một là lỗi đánh máy trong tiêu đề ma trận (`Ma trận theo dõi` thay vì `truy vết`). Hai là một điểm phụ thuộc thiếu tính bắc cầu: T-037 nghiệm thu G4 liệt kê T-032, T-036, T-056 mà không liệt kê T-033–T-035 — nếu T-036 đổi phụ thuộc sau này, T-037 mất neo. Thêm `T-033..T-036` vào phụ thuộc T-037 là xong.

**Một điểm cần quyết định của PO, không phải lỗi kỹ thuật.** Spec vẫn chưa trả lời Skill Studio xây trước hay sau các task T-022–T-024 — xem mục 5. Ngoài ra còn ba ghi chú nhỏ ở mục 6.

Đánh giá chung: **đủ điều kiện ký baseline G0.** Không còn gì chặn giao việc G1.

## 2. Đối chiếu từng mục review lần 1

### P1-01 — Skill Studio: đã xử lý tốt

File 16 mới (~9,6 KB) mô tả đầy đủ SkillVersion, bảy chuyển trạng thái có người thực hiện và điều kiện, UI-13 với bảy vùng hành vi, ranh giới "ToolProposal không phải tool", và AT-074 kèm FIX-SKILL-A. Hai ranh giới quan trọng được giữ đúng: CalculationMethod thật vẫn phải qua G4, và approval của SkillVersion chỉ duyệt phương pháp chứ không duyệt thay đổi model về sau.

Một điểm cần PO quyết định (mục 5): thứ tự xây dựng. T-055 phụ thuộc T-022, T-023, T-024, T-026 — tức là pipeline nội dung chạy trước, editor xây sau. Ngược lại T-027 nghiệm thu G2 lại phụ thuộc T-055. Hai chiều này hợp lệ về mặt đồ thị, nhưng nếu editor có trước thì T-022–T-024 dùng UI-13 ngay từ đầu thay vì làm thủ công rồi đưa vào sau. Không sai, nhưng nên chốt.

### P1-02 — Ranh giới G4: đã xử lý, chọn phương án (a)

D08 đổi thành "Gán thông tin vào model có sẵn", ghi rõ TOOL-06/07 PARAMETER_PATCH, kèm REQ-075/T-056/AT-075 và DEC-21 chờ PO ký. D09 ghi rõ không gọi TOOL-28 ở G4. File 11 mục 2 tuyên bố thẳng "G4 không tạo hình học". Mâu thuẫn tool–workflow–dependency của v1.0 không còn.

### P1-03 — Batch limit: đã xử lý kỹ, vượt mong đợi

File 02 mục 6 giờ khai giới hạn theo loại ChangeSet, giữ 2.000 ô cho cả patch và placement, và tính sẵn phép chia 200×15=3.000 ô thành 2 lô × 1.500 ô. AT-050 mở rộng đúng hướng: thử plan gộp phải `SCOPE_TOO_LARGE`, snapshot/epoch mới giữa hai lô, lỗi lô 2 rollback riêng lô 2, workflow PARTIAL, hai receipts và hai mục Undo, replay không nhân đôi. AT-017 thêm ca biên 501 elements / 2.001 cells. FIX-CAD-A chốt 200 candidates × 15 parameter. Đây là phần sửa chắc nhất trong đợt này.

### P1-04 — Hiệu năng: đã xử lý

Bảng file 12 mục 4 từ 8 dòng lên 17 dòng (thêm QTO, clash, connectivity, parse CAD, placement, ingestion PDF text/scan/OCR, video, XLSX), kèm T-057/D-57 và DEC-13 ghi rõ TBD chặn gate. Đúng như đề xuất: có dòng trước, số chốt sau.

### P1-05 — Multi-Revit-version: đã xử lý

DEC-01 tách target đầu tiên khỏi DEC-19 (danh sách hỗ trợ G1/G6), T-058 sở hữu matrix và test lane, REQ-011/064/065 nối thêm T-058. Nguyên tắc "một major tại G1, lane riêng mới được công bố" rõ ràng.

### P1-06 — Tham chiếu XLSX: đã xử lý

File 05 mục 5.5 giờ ghi "XLSX export không thuộc G1", T-018 sở hữu CSV/HTML, T-042 chỉ hồ sơ Revit. Hết tham chiếu chéo sai.

### P2-01…P2-08: đã xử lý toàn bộ

S12 được trích trong file 08 mục 6.1 và file 09 mục 5 (lần kiểm tra trước của tôi báo thiếu là do bộ lọc grep loại nhầm dòng chứa `15_` — xin đính chính). Ma trận có ghi chú sáu task fixture/gate. Bảng backlog giữ ID ổn định và giải thích ID không phải thứ tự. Nguyên tắc một ChangeSet = một mục Undo có mặt ở file 02, kèm `TransactionGroup.Assimilate` và nguồn S04 cập nhật. Pilot có CI95% và DEC-22. README xác định thư mục hiện tại là nguồn chính, bản sao `docs/` là ảnh chụp v1.0. Bảng gate có cột AT bắt buộc. AT-005 có subcase INFERRED giữ `origin_status` sau duyệt.

## 3. Kiểm tra cơ chế (chạy máy)

| Hạng mục | Kết quả |
|---|---|
| REQ file 01 ↔ ma trận 13 | 75 ↔ 75, khớp 1‑1 |
| AT file 12 ↔ ma trận 13 | 75 ↔ 75, khớp 1‑1 |
| Task file 11 ↔ nhắc trong ma trận | 58 ↔ 58, khớp hai chiều |
| Dependency trỏ task không tồn tại | Không có |
| Chu trình dependency | Không có |
| Link `.md` nội bộ hỏng | Không có (một "MISSING" là URL GitHub trong văn bản, không phải link file) |
| Code fence lẻ | Không có |
| Hash 19/19 file khớp manifest v1.1 | Khớp toàn bộ |
| Patch sửa nội dung REQ-001–073 | Không — các dòng xóa chỉ cập nhật cột task (thêm T-057/T-058), nội dung yêu cầu giữ nguyên |

Số liệu README (75 yêu cầu, 58 nhiệm vụ, 75 nhóm AT) chính xác.

## 4. Cần sửa trước khi ký baseline (2 mục, đều nhỏ)

**R2-01 — Lỗi tiêu đề file 13.** Dòng đầu ghi `# 13 — Ma trận theo dõi yêu cầu…`, trong khi đúng tên là "Ma trận truy vết" như mọi chỗ khác (README, file 01, file 12 đều gọi "truy vết"). Sửa một từ.

**R2-02 — T-037 thiếu neo trực tiếp vào T-033–T-035.** Hiện tại T-037 phụ thuộc `T-032, T-036, T-056`. T-036 có kéo T-034, T-034 kéo T-033, T-033 kéo T-032 — nên hôm nay đồ thị vẫn chạm đủ qua bắc cầu (đã kiểm tra bằng script). Nhưng T-036 là task báo cáo, không phải task tính toán; nếu sau này ai đổi phụ thuộc T-036 thì T-037 "nghiệm thu lát cắt thiết kế" mất neo vào engine tính mà không ai báo. Thêm `T-033..T-036` vào cột phụ thuộc T-037, tức `T-032, T-033..T-036, T-056`. Một dòng, không đụng ID nào.

## 5. Cần PO quyết định (1 mục)

**R2-03 — Thứ tự xây Skill Studio so với pipeline nội dung.** T-055 (xây editor) phụ thuộc T-022/T-023/T-024 (pipeline PDF/video/workbook) và T-026 (regression), đồng thời T-027 (nghiệm thu G2) phụ thuộc T-055. Luồng này nói: làm pipeline trước, editor sau, nghiệm thu cuối. Hợp lệ, nhưng có một lựa chọn khác đáng cân nhắc: xây UI-13 sớm (ngay sau T-011) để T-022–T-024 dùng editor tạo ProcedureCard/Method draft ngay từ đầu, thay vì làm thủ công rồi đưa vào sau. Nếu giữ thứ tự hiện tại thì không cần sửa gì, chỉ cần PO xác nhận đây là chủ ý khi ký DEC-20. Nếu muốn editor sớm thì đổi phụ thuộc T-055 thành `T-011` và cho T-022–T-024 phụ thuộc T-055 — nhưng đó là thay đổi lịch trình, phải cân nhắc năng lực team.

## 6. Ghi chú nhỏ (không chặn ký)

**R2-04 — AT-075 tham chiếu FIX-EQUIP-A nhưng không tham chiếu FIX-CALC-A cho phần run stale.** Dòng AT-075 liệt kê fixture `FIX-CALC-A, FIX-EQUIP-A, FIX-PARAM-A`, nhưng cột thao tác chỉ nói "run stale" mà không nói stale của run nào. Thêm cụm "run stale từ FIX-CALC-A" vào thao tác thì người viết test không phải đoán.

**R2-05 — File 98 nói "58 task" nhưng bảng gate vẫn đếm được.** Không sai — chỉ ghi nhận số đã cập nhật đúng ở README (58 task). Không cần sửa.

**R2-06 — Gói `mep-bim-ai-spec-v1.zip` ở `docs/` vẫn là ảnh chụp v1.0.** README đã ghi rõ đây là ảnh cũ và không dùng để giao việc. Không cần sửa, chỉ nhắc để đừng ai giải nén nhầm khi onboard người mới — nên ghi thêm ngày version vào tên file zip ở lần xuất tiếp theo.

## 7. Thứ tự nên làm

Sửa R2-01 và R2-02 trong một đợt (hai dòng, không đụng ý nghĩa yêu cầu nào, không cần tăng version — ghi vào changelog 1.1 là đủ). Sau đó PO ký DEC-20/DEC-21 kèm xác nhận R2-03, rồi ký baseline G0 và giao T-001. Các DEC còn lại (01/19/13/22) giữ nguyên lịch đã ghi trong spec.

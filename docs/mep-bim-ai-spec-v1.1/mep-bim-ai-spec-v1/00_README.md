# Bộ đặc tả AI Assistant cho MEP/BIM trên Revit

**Phiên bản:** 1.1 — 12/10/2026  
**Trạng thái:** Đề xuất để rà soát, chốt phạm vi và giao việc.  
**Đối tượng:** BIM Manager, kỹ sư MEP, Product Owner, nhóm phát triển Revit/AI, QA và vận hành.

## 1. Bộ tài liệu này dùng để làm gì?

Bộ spec chuyển bài hướng dẫn kiến trúc trước đó thành yêu cầu có thể giao việc, triển khai theo chặng và nghiệm thu. Có **75 yêu cầu**, **58 nhiệm vụ**, **75 nhóm ca nghiệm thu** và ma trận truy vết giữa chúng. Tài liệu mô tả hợp đồng, dữ liệu và hành vi; không chứa mã nguồn ứng dụng.

Chưa có ứng dụng, test suite, bộ CAD/RVT/Excel/video chuẩn hoặc kết quả đo được tạo trong lần viết spec này. Các tỷ lệ chất lượng, giới hạn và thời gian là mục tiêu đề xuất, phải được xác nhận trên dữ liệu thật trước khi cam kết phát hành.

Nguồn định hướng là bài “Hướng dẫn xây dựng AI Assistant cho MEP & BIM trên Revit” đã được chuyển thành HTML trong cuộc trao đổi. Bộ spec giữ hai quy trình: thiết kế mới và dựng BIM từ thiết kế có sẵn; bổ sung hợp đồng và tiêu chí kiểm chứng chi tiết hơn.

## 2. Mục lục

| File | Nội dung | Người nên đọc trước |
|---|---|---|
| [01 — PRD và yêu cầu](01_PRD_Pham_vi_va_yeu_cau.md) | Mục tiêu, phạm vi, vai trò, 75 yêu cầu và điều kiện thành công | PO, TL, SME, QA |
| [02 — Kiến trúc và ADR](02_Kien_truc_va_quyet_dinh.md) | Module, triển khai, IPC, nhất quán và recovery | TL, REV, DATA, AI |
| [03 — Mô hình dữ liệu](03_Mo_hinh_du_lieu.md) | Thực thể, IDs, units, provenance, revision và dependency | DATA, REV, KB |
| [04 — Revit Add-in và UI](04_Revit_Addin_va_UI.md) | Màn hình, scope, parameter, preview, Transaction, Undo/Cancel | REV, UX, QA |
| [05 — Tool, API và MCP](05_Tool_API_MCP.md) | Danh mục tool, schema contract, lỗi, quyền, MCP | TL, REV, AI |
| [06 — Kho kiến thức và RAG](06_Kho_kien_thuc_RAG.md) | PDF/video/XLSX, duyệt, retrieval, citation, feedback | KB, AI, SME |
| [07 — Workflow thiết kế MEP](07_Workflow_thiet_ke_MEP.md) | Công năng, basis, tính toán, thiết bị, thuyết minh | SME, PO, DATA |
| [08 — CAD-to-BIM và Family](08_CAD_to_BIM_Family.md) | CAD parser, transform, candidates, family, placement, diff/routing | CAD, REV, SME |
| [09 — QA, QTO và hồ sơ](09_QA_QTO_Ho_so.md) | Rule/issue, clash, connector, đo bóc, export, view/sheet | BIM Manager, QA, REV |
| [10 — Agent và vận hành](10_Agent_Phan_quyen_Van_hanh.md) | Workflow, quyền, budget, secrets, tenant, release/support | AI, TL, OPS |
| [11 — Backlog và tiến trình](11_Backlog_va_ke_hoach.md) | 58 task, dependency, output và gate G0–G7 | Cả nhóm |
| [12 — Kiểm thử, nghiệm thu](12_Kiem_thu_Nghiem_thu.md) | Fixture, hiệu năng, 75 nhóm AT và bằng chứng | QA, SME, PO |
| [13 — Ma trận truy vết](13_Ma_tran_truy_vet.md) | REQ → spec → task → AT → gate | PM, QA, Reviewer |
| [14 — Biểu mẫu và quyết định mở](14_Bieu_mau_va_quyet_dinh_mo.md) | Các điểm cần chốt, mẫu giao việc, nghiệm thu và rủi ro | PO, TL, SME |
| [15 — Nguồn tham khảo](15_Nguon_tham_khao.md) | Tài liệu kỹ thuật chính thức và giới hạn áp dụng | TL, người review |
| [16 — Skill Studio và soạn thảo](16_Skill_va_Soan_thao.md) | UI-13, SkillVersion, vòng đời review/publish và tool registry | SME, KB, AI, QA |

Các đường dẫn tương đối được giữ để dùng sau khi giải nén cả thư mục. Sơ đồ sử dụng Mermaid; trình đọc Markdown hỗ trợ Mermaid sẽ hiển thị trực quan. Nếu trình đọc không hỗ trợ, phần chữ và bảng vẫn chứa đầy đủ yêu cầu.

## 3. Cách bắt đầu

1. PO đọc file 01 và 14 để chốt phạm vi, Revit target, nhiệm vụ đầu tiên và nguồn dữ liệu.
2. TL/REV đọc file 02–05, làm PoC T-002 trước khi cam kết cơ chế ghi/recovery.
3. SME/QA chuẩn bị fixtures và đáp án theo file 12; không đợi viết xong phần mềm mới xác định kết quả đúng.
4. Giao các task G1 theo dependency ở file 11. Bắt đầu với lát cắt đọc dữ liệu → kiểm tra → preview/apply → QTO.
5. Mỗi lần nghiệm thu cập nhật evidence theo file 13; chưa có bằng chứng thì vẫn chưa đạt.

Đường đọc cho người quản lý: **00 → 01 → 11 → 12 → 14**.  
Đường đọc cho đội kỹ thuật: **01 → 02 → 03 → 04 → 05**, sau đó module phụ trách.  
Đường đọc cho chuyên gia kiến thức: **06 → 16 → 07 → 08 → 09 → 12**.

## 4. Ranh giới các chặng

| Chặng | Kết quả sử dụng được |
|---|---|
| G0 | Quyết định và dữ liệu đủ để triển khai, PoC xác minh khả thi |
| G1 | Bộ công cụ Revit nền tảng dùng độc lập, chưa cần AI |
| G2 | Tra cứu có nguồn và Skill Studio để chuyên gia soạn, review, kiểm thử và publish kỹ năng |
| G3 | Agent/MCP phối hợp công cụ theo workflow đã định nghĩa |
| G4 | Method thực, báo cáo draft và gán thông tin thiết kế vào model có sẵn; không tạo hình học |
| G5 | Một lát cắt CAD-to-BIM được đo trên bản vẽ/family chuẩn |
| G6 | Pilot thương mại với tenant, vận hành, hỗ trợ và số liệu hiệu quả |
| G7 | Tự động dựng tuyến có giới hạn, theo support matrix |

G5-EXT là gói hồ sơ Revit; G7-EXT là gói tạo Family từ template. Chúng được bật bằng quyết định scope riêng. Chưa bật/chưa test thì không được công bố là năng lực sẵn có.

## 5. Nguyên tắc không được phá vỡ khi triển khai

- AI đề xuất và điều phối; các phép tính, kiểm tra và ghi model có công cụ xác định.
- Scope, nguồn, đơn vị, phiên bản và quyền truy cập luôn tường minh.
- Ghi mô hình cần preview/approval theo policy và kiểm tra lại trạng thái trước thực thi.
- Không báo success khi chưa biết trạng thái thực tế; không tự retry ghi khi kết quả còn chưa rõ.
- “Đã đổi trong phiên Revit” khác “đã Save/Sync”.
- Tài liệu gốc/nhận xét của AI không tự cấp quyền hoặc trở thành quy tắc được duyệt.
- Thiếu dữ liệu critical phải được làm rõ; không thay bằng giả định âm thầm.
- Mỗi phần mở rộng cần requirement, contract, test và giới hạn hỗ trợ.

## 6. Những quyết định chưa có dữ liệu để chốt

Chưa biết phiên bản Revit thực tế, parameter GUIDs, công trình mẫu, bộ tiêu chuẩn áp dụng, bảng tính cần chuyển, đội ngũ, hạ tầng, provider AI và quyền khai thác tài liệu. File 14 ghi owner và mốc cần quyết định; các công việc độc lập có thể tiếp tục nhưng không bỏ qua blocker liên quan.

**Revit 2025/.NET 8 chỉ là cấu hình tham chiếu đề xuất cho việc lập kế hoạch**, không phải khẳng định người dùng đang sử dụng bản này. G1 chỉ hỗ trợ một major version với danh sách build được chốt bằng DEC-01/DEC-19 ở G0. G6 giữ lane đó hoặc mở thêm các lane đã build/test riêng theo danh sách được PO duyệt; không mặc định hỗ trợ các bản khác. Nếu chọn Revit khác, cập nhật ADR, adapter build, fixtures và support matrix trước G1.

## 7. Quy ước mã và nguồn chân lý

- REQ-xxx: yêu cầu; file 01 là danh mục chính.
- T-xxx: công việc; file 11 là danh mục chính.
- AT-xxx: nhóm nghiệm thu; file 12 là danh mục chính.
- FIX-xxx: bộ dữ liệu kiểm thử phải chuẩn bị.
- D-xx: đầu ra phát triển; chưa phải file có sẵn trong gói.
- ADR-xx: quyết định kiến trúc; DEC-xx: quyết định còn phải chốt.
- EXT: yêu cầu có điều kiện theo feature flag/phạm vi được duyệt.

Khi phát hiện mâu thuẫn, tạo issue spec, chọn một quyết định có người duyệt và cập nhật mọi tài liệu liên quan cùng version; không để đội phát triển tự chọn cách có lợi cho kết quả test.

### Nguồn chính và các bản sao

Thư mục mep-bim-ai-spec-v1/ này là nguồn chính duy nhất của bộ spec; tên thư mục được giữ ổn định dù nội dung lên v1.1. Ba file cùng tên ở docs/ (00_README.md, 11_Backlog_va_ke_hoach.md, 12_Kiem_thu_Nghiem_thu.md) và mep-bim-ai-spec-v1.zip là bản sao/ảnh chụp v1.0, không dùng để giao việc sau lần sửa này. Không sửa song song các bản sao; gói xuất mới phải sinh từ nguồn chính và ghi version/hash. Không xóa các bản ngoài thư mục trong đợt sửa này.

[99 — Review v1.0](99_Review_v1.md) giữ nguyên như bằng chứng lịch sử; số lượng và nhận xét trong đó mô tả v1.0. [98 — Đối chiếu xử lý review](98_Review_resolution_v1_1.md) ghi cách xử lý từng P1/P2 và các quyết định còn cần ký.

## 8. Lịch sử phiên bản

| Phiên bản | Ngày | Thay đổi |
|---|---|---|
| 1.0 | 11/10/2026 | Bộ spec đầu tiên từ kiến trúc đã thảo luận; thêm requirements, contracts, backlog, test cases và traceability |
| 1.1 | 12/10/2026 | Xử lý review P1/P2; thêm Skill Studio, ranh giới G4, batch/Undo, support matrix, performance workloads, AT/gate và quy tắc pilot; giữ nguyên các ID cũ, thêm REQ/AT-074–075 và T-055–058 |

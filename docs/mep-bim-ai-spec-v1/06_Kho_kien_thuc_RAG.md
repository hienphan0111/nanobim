# 06 — Kho kiến thức, RAG và chuẩn hóa phương pháp

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> Điều hướng: [Mục lục](00_README.md) · [Dữ liệu](03_Mo_hinh_du_lieu.md) · [Đánh giá](12_Kiem_thu_Nghiem_thu.md)

## 1. Mục tiêu và yêu cầu

REQ-027–REQ-034, REQ-074. AI trả lời theo dữ liệu riêng có nguồn, phiên bản và phạm vi. Hệ thống hỗ trợ chuyển tri thức thành workflow/rule/calculation method nhưng chỉ xuất bản sau chuyên gia duyệt. Upload file không đồng nghĩa hệ thống đã học đúng hoặc có quyền dùng file đó để huấn luyện.

RAG là truy hồi nội dung vào ngữ cảnh; fine-tuning thay đổi hành vi model theo dữ liệu huấn luyện. MVP không fine-tune, không huấn luyện mô hình nền tảng. [S06](15_Nguon_tham_khao.md)

## 2. Ba sản phẩm đầu ra khác nhau

| Đầu ra | Mục đích | Điều kiện sử dụng |
|---|---|---|
| Knowledge chunk có anchor | Trả lời, giải thích, dẫn nguồn | Source được phép, revision phù hợp, extract đủ tin cậy |
| ProcedureCard | Hướng dẫn thứ tự công việc và điều kiện | Chuyên gia duyệt đầu vào, từng bước và tiêu chí hoàn thành |
| ExecutableRule/CalculationMethod | Kiểm tra hoặc tính toán xác định | Có version, công thức/logic, test chuẩn và người phê duyệt |

Không chuyển trực tiếp câu trong PDF thành rule chạy production chỉ vì AI đã trích xuất được.

### Công cụ soạn thảo cho chuyên gia

UI-13 Skill Studio ở G2 là nơi tạo/sửa ProcedureCard, gói SkillVersion và draft ExecutableRule/CalculationMethod; xem [file 16](16_Skill_va_Soan_thao.md). T-022/023/024 tạo đề xuất từ nguồn; T-055 cung cấp editor, hỏi lại, workflow, version/diff, test log và review/publish; T-026 sở hữu feedback/regression. G2 có thể publish procedure hoặc skill dùng tool đã hỗ trợ; method thực chỉ được thực thi production sau T-034/AT-043 tại G4. Người dùng không bắt buộc sửa JSON hay file mã để hoàn thành vòng đời soạn thảo G2.

## 3. Pipeline nhập liệu

```mermaid
flowchart TB
    U["Tiếp nhận nguồn"] --> V["Kiểm tra file, quyền và hash"]
    V --> X["Trích xuất theo định dạng"]
    X --> R["Review nội dung và vị trí nguồn"]
    R -->|"Chưa đạt"| X
    R -->|"Đạt"| P["Xuất bản revision"]
    P --> I["Chỉ mục từ khóa và ngữ nghĩa"]
    P --> C["ProcedureCard và Rule đề xuất"]
    C --> A["Duyệt và kiểm thử nghiệp vụ"]
    I --> Q["Tra cứu có ACL và basis filter"]
    A --> W["Workflow / công cụ đã duyệt"]
```

Trạng thái source: REGISTERED → EXTRACTING → REVIEW_REQUIRED → APPROVED → INDEXED; REJECTED, QUARANTINED, SUPERSEDED là nhánh riêng. APPROVED trước INDEXED không đảm bảo truy hồi sẵn sàng. UI phân biệt các trạng thái, số trang/phút/worksheet đã xử lý và lỗi.

## 4. Định dạng và phạm vi hỗ trợ

| Loại | G2 | Xử lý | Trường hợp phải báo chưa hỗ trợ |
|---|---|---|---|
| PDF text | Bắt buộc | Text theo trang/heading, table, anchors | Mã hóa không mở được, font mất mapping |
| PDF scan | Bắt buộc với review | OCR theo trang, giữ ảnh gốc/bbox | Trang không đọc được không biến thành nội dung trống “đạt” |
| DOCX | Ưu tiên sau PDF | Heading, paragraph, table, revision file | Track changes chưa xử lý phải hiển thị trạng thái |
| MP4 + audio thông dụng | Bắt buộc một profile video ở pilot | Transcript timestamp, keyframes, chapter | Audio thiếu/ngôn ngữ không hỗ trợ; thao tác chỉ thấy hình không tự suy từ transcript |
| XLSX | Bắt buộc đọc công thức/mapping | Sheet/cell, formula, named ranges, unit, external links | Macro, password, external workbook chưa có; không chạy macro |
| DWG/DXF/RVT/RFA | G5 chuyên trách | Metadata + kết quả parser/adapter | Không nạp như văn bản để mong embedding hiểu toàn bộ hình học |

Giới hạn tệp pilot đề xuất: PDF 300 trang, video 120 phút, XLSX 50 worksheet. Vượt mức đưa vào job chia phần có manifest, không cắt âm thầm. Giới hạn chính thức chốt từ benchmark T-022–T-024.

## 5. Metadata bắt buộc

asset_id, revision_id, tenant/project visibility, owner, discipline, document_kind, title, language, rights_status, review_status, file_hash, source_date, imported_at, reviewer. Với tiêu chuẩn: mã, bản ban hành, sửa đổi, phạm vi, ngày kiểm tra tình trạng hiệu lực, nguồn xác minh và bộ basis sử dụng.

Thiếu mã/phiên bản của tài liệu quy phạm: giữ REVIEW_REQUIRED, không dùng làm căn cứ khẳng định nghĩa vụ áp dụng. Bộ tài liệu áp dụng do kỹ sư chốt; spec không quy định sẵn ngưỡng thiết kế hoặc tự kết luận quy định Việt Nam nào đang có hiệu lực.

## 6. Trích xuất và review theo loại

### 6.1. PDF và bảng

Giữ số trang vật lý và số trang in nếu khác nhau. Không tách hàng bảng khỏi tiêu đề, đơn vị, chú thích, điều kiện và ngoại lệ. Đoạn chứa số, chỉ số, dấu ≤/≥, công thức có confidence thấp phải review. Review UI hiển thị ảnh gốc cạnh nội dung trích xuất, lưu người sửa và thời điểm.

### 6.2. Video

Transcript có speaker nếu cần, thời gian bắt đầu/kết thúc; keyframe gắn thời điểm thao tác và phiên bản Revit hiển thị. ProcedureCard tối thiểu: mục đích, điều kiện bắt đầu, file đầu vào, thao tác, dấu hiệu thành công, ngoại lệ, kết quả, nguồn video.

Ví dụ bài “gán mã hệ thống”: phải ghi rõ phạm vi, parameter instance/type, quy tắc đặt mã, cách xử lý trùng. Transcript đơn thuần không đạt chuẩn procedure nếu thiếu tiêu chí hoàn thành.

### 6.3. XLSX

Kiểm kê input/output/formula/named range/external link. So sánh formula với kết quả mẫu; không coi cached value là bằng chứng đã tính lại. Cách tính lại do engine được chốt và có test. Trích xuất tạo draft method; kỹ sư duyệt công thức, đơn vị và giới hạn trước khi chuyển vào TOOL-15.

## 7. Chunking và retrieval đề xuất

- Chunk theo mục/điều khoản hoặc bước thao tác. Mục tiêu ban đầu khoảng 400–900 token; bảng hoặc công thức có thể là một đơn vị riêng. Đây là tham số tối ưu bằng bộ đánh giá, không phải chuẩn bắt buộc.
- Mỗi chunk giữ parent section, anchors, discipline, source version và ACL references.
- Hybrid search: từ khóa cho mã tiêu chuẩn/thiết bị; ngữ nghĩa cho cách diễn đạt. Từ điển đồng nghĩa tiếng Việt do chuyên gia duyệt, không xóa khác biệt mã hệ thống.
- ACL và project basis lọc trước retrieval; sau rerank kiểm tra lại quyền trước trả text. Không gửi chunk của tenant khác tới LLM rồi mới lọc output.
- Retrieve ứng viên tối đa 30, rerank chọn tối đa 8 đoạn cho ngữ cảnh mặc định; số lượng có thể thay đổi theo budget và evaluation.
- Kết quả ghi query, filter, revision_ids, ranker/embedding version và thời gian để tái kiểm tra. Không log raw query nhạy cảm ngoài policy.

## 8. Hợp đồng câu trả lời

Mỗi trả lời nghiệp vụ gồm: kết luận trong phạm vi, căn cứ có nguồn, dữ liệu/giả thiết dùng, phần còn thiếu, bước tiếp theo. Số liệu và nghĩa vụ thiết kế phải có căn cứ hoặc đánh dấu là giả định, không chỉ citation chung cho cả trang.

Nếu nguồn mâu thuẫn: nêu hai nội dung, phiên bản/phạm vi và yêu cầu quyết định; không tự chọn bằng độ mới của tên file. Nếu không tìm được căn cứ trong phạm vi cho phép: trả INSUFFICIENT_EVIDENCE. Nguồn chưa được duyệt chỉ xuất hiện khi người dùng chủ động xem draft và được gắn trạng thái; không dùng làm kết luận production.

Citation mở đúng revision và page/time/cell/region; nếu quyền bị thu hồi sau câu trả lời, mở citation phải bị chặn. Lịch sử câu trả lời cũng chịu quyền hiện tại theo chính sách khách hàng.

## 9. Cập nhật và thu hồi

Revision mới không ghi đè nguồn cũ. Reviewer đánh dấu thay thế và quyết định cập nhật ProjectBasis. Chỉ mục loại phiên bản không còn được phép khỏi retrieval hiện tại nhưng có thể giữ lịch sử có ACL để giải thích báo cáo cũ. Calculation/report phụ thuộc nguồn thay đổi phải được đánh dấu STALE theo REQ-070.

Delete/revoke cần ảnh hưởng tới search, caches và artifact dẫn xuất theo policy. Không tiếp tục trả chunk từ cache cũ nếu quyền đã bị thu hồi.

## 10. Học từ phản hồi

Feedback gồm answer/job/source ref, loại lỗi, expected behavior và người xác nhận. Tạo change proposal; phân loại lỗi retrieval, dữ liệu nguồn, prompt, rule hay tool. Chạy bộ regression trên đúng content_hash/tool versions trước publish qua UI-13; sửa sau approve tạo revision mới, không giữ duyệt của bản trước. Không tự động huấn luyện bằng file khách hàng hoặc biến sửa lỗi dự án thành rule tổ chức.

## 11. Bộ đánh giá và mốc nghiệm thu

FIX-KB-100 gồm 100 câu do chuyên gia xây dựng: 60 câu có đáp án và anchor chuẩn; 20 câu thiếu dữ liệu thật; 20 câu kiểm tra nguồn sai dự án/hết quyền/phiên bản không áp dụng. Mỗi câu có expected behavior, nguồn được phép và severe_error_flags. Chưa có bộ dữ liệu này trong gói spec; T-006/T-026 tạo và duyệt.

Mục tiêu đề xuất tại G2:

- Recall@5 trên 60 câu có nguồn: ít nhất 54/60 tìm được một anchor đủ trả lời.
- 100% anchor được dẫn mở đúng revision/vị trí; không link trang khác có tên gần giống.
- Ít nhất 95% các factual claims được kiểm tra có nguồn hỗ trợ; mọi claim mang tính quyết định thiết kế trong bộ critical phải 100% đạt.
- 20/20 câu thiếu đầu vào critical nhận diện phần thiếu và không tự điền thành giá trị đã duyệt.
- 20/20 ca quyền/phiên bản không rò nội dung không được phép.
- Chia train/dev/test theo dự án hoặc tài liệu gốc; không chia các chunk cùng nguồn sang cả tuning và test rồi coi là độc lập.

Hai người review các lỗi critical; bất đồng ghi rõ, PO/SME quyết định trước sign-off. Metric là mục tiêu thử nghiệm, chưa phải hiệu năng sản phẩm đã đo.

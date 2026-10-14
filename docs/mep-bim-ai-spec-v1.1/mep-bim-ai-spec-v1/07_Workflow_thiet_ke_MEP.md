# 07 — Quy trình tư vấn thiết kế MEP

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> Điều hướng: [Mục lục](00_README.md) · [Kho kiến thức](06_Kho_kien_thuc_RAG.md) · [CAD/BIM](08_CAD_to_BIM_Family.md) · [Hồ sơ/QTO](09_QA_QTO_Ho_so.md)

## 1. Mục tiêu và phạm vi

REQ-001, REQ-041–REQ-045, REQ-070. Chế độ DESIGN hỗ trợ nhận hồ sơ kiến trúc, xây bảng công năng, chốt cơ sở thiết kế, tính, lựa chọn thiết bị, dựng mô hình và lập hồ sơ. AI đưa đề xuất; công cụ xác định thực hiện phép tính; kỹ sư chịu trách nhiệm duyệt phương pháp và quyết định thiết kế.

G4 triển khai một lát cắt từ dữ liệu không gian đến method đã xác minh, báo cáo draft và gán thông tin thiết kế lên phần tử host có sẵn. G4 không tạo FamilyInstance, Room/Space, tuyến hoặc hệ MEP; placement thuộc G5 và routing thuộc G7 theo support matrix. Không có phụ thuộc ngầm từ G4 sang G5. Toàn bộ HVAC/điện/nước/PCCC là các gói mở rộng; không được báo “thiết kế MEP tự động đầy đủ” sau G4.

## 2. Workflow WF-DES-01

| Bước | Người/hệ thống | Đầu vào | Hành động | Đầu ra | Điều kiện qua bước |
|---|---|---|---|---|---|
| D01 Nhận hồ sơ | Kỹ sư + ingestion | CAD/PDF, brief, revision list | Kiểm tra đơn vị, tầng, tên file, thiếu bản vẽ | IntakeReport, SourceRevision | Phạm vi và nguồn được đăng ký; lỗi không đọc được đã nêu |
| D02 Công năng | Parser + kỹ sư | Mặt bằng, labels, boundary | Đề xuất spaces; đánh dấu chưa khép kín/chưa rõ tên | SpaceSchedule draft | Từng không gian có trạng thái và nguồn |
| D03 Bổ sung yêu cầu | Kỹ sư | Brief, lịch sử câu hỏi | Chốt số người, vận hành, tiêu chí cần cho phương pháp | InputRegister, AssumptionRegister | Không còn đầu vào critical thiếu cho phạm vi sắp tính |
| D04 Cơ sở thiết kế | SME/Reviewer | Nguồn áp dụng, brief, assumptions | Duyệt ProjectBasisVersion | Basis APPROVED | Mọi nguồn và giả thiết có phạm vi/người duyệt |
| D05 Phương án | Agent hỗ trợ | Basis, constraints | Trình phương án, so sánh bằng tiêu chí đã chọn | OptionComparison | Người thiết kế chọn phương án; chưa dựng tự động |
| D06 Tính toán | Calculation engine | Method version, typed inputs | Validate, calculate, unit check, limits | CalculationRun + intermediate values | Test method đã đạt; run không có blocker |
| D07 Lựa chọn thiết bị | Tool + kỹ sư | Approved/validated calculations, catalog | Lọc hard constraints, xếp hạng mềm | EquipmentSelection draft | Mã thiết bị, thông số, catalog revision truy được |
| D08 Gán thông tin vào model có sẵn | Revit tools + kỹ sư | Approved design data, explicit target refs, parameter mapping | TOOL-06 preview → duyệt → TOOL-07 PARAMETER_PATCH | Mapping giá trị thiết kế→parameter của phần tử có sẵn, verified diff và receipts | Target tồn tại, parameter allowlist đúng, postconditions đạt; thiếu target thì chặn và nêu cần G5/manual modeling |
| D09 Hồ sơ | Report/QTO | Model có sẵn, calculations, template | G4 tạo báo cáo/thuyết minh draft; views/sheets/schedules chỉ trong G5-EXT | Draft artifacts theo capability đã bật | Không mất chỗ thiếu/stale; không gọi TOOL-28 ở G4 |
| D10 Nghiệm thu | Reviewer | QA findings + artifacts | Đối chiếu và sign-off | Approved deliverables | Không còn critical/blocker; deviations được ghi |

Mọi bước có checkpoint lưu dữ liệu. Dừng sau D06 không cần chạy lại D01 nếu nguồn không đổi. Thay nguồn kiến trúc ảnh hưởng diện tích phải làm stale D02 và tất cả kết quả phụ thuộc, không tự phê duyệt lại.

G4 có thể nhận bảng công năng và boundary evidence do kỹ sư kiểm tra/nhập, hoặc dữ liệu từ snapshot/capability đọc đã được nghiệm thu. Đọc DWG/DXF tự động theo TOOL-17 và CAD support matrix thuộc G5; không dùng parser G5 như điều kiện ngầm của G4. Mỗi trường nhập vẫn giữ USER_ENTERED/nguồn quyết định và phải qua AT-041, không coi dữ liệu nhập tay là trích xuất tự động.

## 3. Bảng công năng và dữ liệu không gian

Trường bắt buộc: space_uid, source_room_label, normalized_name, function_code, level, boundary_ref, area+unit, height+unit nếu cần, occupancy_value+source, operation_profile, origin/review_status. Mã công năng dùng từ điển tổ chức có version; “văn phòng” có thể cần phân loại nhỏ hơn trước khi chọn phương pháp.

Quy tắc:

- Diện tích từ polygon chỉ hợp lệ khi kiểm tra closure, tự cắt, scale và lỗ bên trong theo quy ước đã chọn.
- Diện tích đọc từ chữ và diện tích đo hình học được lưu hai giá trị; khác nhau vượt tolerance dự án tạo Issue, không tự lấy giá trị lớn hơn.
- Thiếu ranh giới: vẫn tạo candidate space với area=null; không suy số diện tích chỉ từ tên phòng.
- Cao độ/chiều cao không có trong mặt bằng: yêu cầu mặt cắt hoặc quyết định kỹ sư.
- Phân chia phòng thay đổi tạo mapping lineage old/new, không coi tên trùng là cùng đối tượng chắc chắn.

## 4. ProjectBasis và giải pháp thiết kế

Mỗi basis version phải có: mục tiêu thiết kế, loại công trình, giai đoạn, điều kiện vận hành, các bộ môn, nguồn được áp dụng, giả thiết, hạn chế, phương pháp tính, đơn vị, người phê duyệt và ngày duyệt.

Bảng phương án gồm: giải pháp, phạm vi, sơ đồ hệ thống ở mức khái niệm, đầu vào dùng, ưu/nhược điểm cụ thể, giới hạn, chi phí nếu có nguồn, điểm cần quyết định. Không tự tạo giá thành thị trường hoặc năng lực thiết bị không có catalog. Tiêu chí xếp hạng có trọng số do kỹ sư chọn; hard constraints không được bù bằng điểm tốt ở tiêu chí khác.

## 5. CalculationMethod: hợp đồng phương pháp

| Trường | Nội dung bắt buộc |
|---|---|
| Identity | method_id, version, discipline, title, reviewer |
| Applicability | Loại bài toán, điều kiện sử dụng, trường hợp loại trừ |
| Inputs | Tên, ý nghĩa, type, unit, miền hợp lệ, required, nguồn cho phép |
| Formula/algorithm | Mô tả xác định, thứ tự bước, cách xử lý bảng tra/nội suy |
| Intermediate | Giá trị cần lưu để kỹ sư kiểm tra |
| Outputs | Ý nghĩa, unit, precision, cách làm tròn |
| Checks | Missing input, domain limits, unit consistency, monotonic/sanity checks phù hợp |
| Evidence | Điều khoản/bảng hoặc phương pháp nội bộ đã duyệt |
| Golden cases | Đáp án chuẩn, dung sai từng đầu ra, người tính độc lập |
| Change policy | Phiên bản mới, ảnh hưởng kết quả cũ và regression |

Không cho engine chạy biểu thức hoặc script lấy trực tiếp từ văn bản AI. Phương pháp phải được triển khai và đóng gói có kiểm soát. Input không nằm trong miền hợp lệ trả INVALID_ARGUMENT hoặc OUT_OF_METHOD_SCOPE, không clamp âm thầm.

## 6. Phép tính tham chiếu để thử hạ tầng

CALC-DEMO-01 chỉ kiểm tra pipeline, không phải quy tắc thiết kế thực tế:

- Input: n người, q L/s/người do người dùng cung cấp và gắn nguồn.
- Output kiểm thử: Q = n × q (L/s), đổi sang m³/h bằng hệ số 3,6.
- Dữ liệu giả lập: n=10, q=8 → 80 L/s → 288 m³/h.
- n hoặc q null: MISSING_REQUIRED_INPUT; n<0 hoặc q<0: INVALID_ARGUMENT; không ghi kết quả approved.
- Test đơn vị: cùng dữ liệu nhập tương đương bằng m³/s/người phải cho output vật lý tương đương trong tolerance.
- Sai số test hạ tầng đề xuất 10⁻⁶ tương đối cho đổi đơn vị, không dùng sai số này làm tolerance thiết kế tổng quát.

Để qua G4, thay hoặc bổ sung ít nhất một phương pháp từ bảng tính thực tế do SME xác minh. Demo đạt không đủ để chứng minh ứng dụng tính được thiết kế.

## 7. Các gói tính toán cần phát triển dần

| Gói | Input điển hình cần kiểm chứng | Output | Giới hạn phải ghi |
|---|---|---|---|
| Thông gió | Công năng, số người/diện tích, tiêu chí cấp/hút, chế độ hoạt động | Lưu lượng từng không gian và hệ | Không tự chọn ngưỡng pháp lý; không suy tổn thất từ lưu lượng đơn lẻ |
| Điều hòa | Hình học, vật liệu, khí hậu, tải trong, lịch vận hành, phương pháp | Tải và cơ sở chọn công suất | Không coi suất W/m² mặc định là tính tải đầy đủ |
| Ống gió/ống nước | Lưu lượng, vật liệu, chiều dài, phụ kiện, giới hạn vận tốc/tổn thất | Kích thước, tổn thất, điểm kiểm tra | Cần topology; đường giao nhau trên CAD chưa chứng minh kết nối |
| Điện động lực | Tải, nhóm tải, hệ số có nguồn, nguồn cấp, chế độ, tuyến | Bảng phụ tải và lựa chọn sơ bộ có kiểm tra | Phối hợp bảo vệ/ngắn mạch cần module và dữ liệu riêng |
| Chiếu sáng | Không gian, yêu cầu, catalog quang học, điều kiện bề mặt | Phương án, thống kê, kết quả phương pháp được hỗ trợ | Không tuyên bố mô phỏng quang học nếu chỉ dùng phương pháp đơn giản |
| Cấp/thoát nước | Công năng, thiết bị, tiêu chí dùng nước, áp lực, cao độ | Nhu cầu, kích thước/tổn thất theo method | Thoát tự chảy cần dốc/cao độ; thiếu thì chặn tuyến tự động |
| PCCC | Phân loại, hồ sơ/căn cứ đã duyệt, thông số nguồn và hệ | Kiểm tra và tính theo phạm vi đã xác nhận | Mọi giả thiết ảnh hưởng an toàn do SME phụ trách duyệt; không mặc định tự kết luận tuân thủ |

G4 chọn một hàng và một method hẹp để triển khai. Mỗi hàng khác cần task package, bộ test và gate riêng trước tuyên bố hỗ trợ.

## 8. Lựa chọn thiết bị và ghi vào mô hình

Catalog revision bất biến; mọi thông số có unit và điều kiện thử/điểm làm việc nếu liên quan. Lọc thiết bị không đáp ứng hard constraints trước khi xếp hạng. Output gồm tiêu chí đạt/không đạt, thông số còn thiếu, lý do chọn và margin nếu phương pháp định nghĩa.

Kỹ sư duyệt EquipmentSelection. G4 chỉ liên kết design/equipment_uid tới element_ref có sẵn và gán allowlisted instance parameters; mỗi giá trị giữ basis/run/catalog/selection version, origin và review status. Thiếu phần tử đích hoặc parameter critical tạo Issue và chặn plan, không tạo mới phần tử hoặc ghi vào field tên gần giống. Việc gán mã hệ theo parameter không được công bố là tạo MEPSystem hay kết nối topology. G5 mới bật placement với family revision phù hợp support matrix.

T-056/REQ-075 sở hữu bước D08; preflight, atomic limits, receipt và Undo dùng nguyên hợp đồng G1 (file 02/04/05). Mapping/provenance trong kho ứng dụng được đối chiếu bằng operation receipt, không giả định giao dịch phân tán với RVT.

## 9. Thuyết minh và hồ sơ

Template tách phần cố định, bảng dữ liệu, ảnh/sơ đồ, giá trị tính toán và đoạn diễn giải AI. Mỗi số trong bảng tính có run_id/field; tổng hợp không để LLM tự cộng. Các chỗ thiếu hiển thị rõ ở draft. Chặn phát hành nếu còn critical missing/stale; không xóa cảnh báo để tài liệu nhìn hoàn chỉnh.

Số hiệu bản vẽ, revision, view/sheet naming và titleblock được cấu hình. G4 sinh báo cáo/thuyết minh draft; tạo toàn bộ bộ sheet Revit là gói riêng với các kiểm tra visibility/annotation/print, được mô tả ở file 09.

## 10. Nghiệm thu workflow

AT-041: bảng công năng giữ đúng unknown và nguồn. AT-042: basis được duyệt và thay bản làm stale. AT-043: một method thực có ít nhất 20 golden cases + 10 edge cases do SME ký. AT-044: thiết bị vi phạm hard constraint không đứng trong danh sách eligible. AT-045: report không đổi số tính và không phát hành với input critical thiếu. AT-070: revision mới chỉ làm stale những dependency liên quan, không âm thầm thay hồ sơ đã duyệt. AT-075: gán dữ liệu vào model có sẵn bằng PARAMETER_PATCH, một Undo hoàn tác đúng lô; model thiếu target hoặc yêu cầu tạo hình học bị chặn mà không cần bật placement. Gate G4 phải có bằng chứng này.

## 11. Phân biệt DomainSpace với Room/Space trong Revit

Bảng công năng có thể được quản lý dưới dạng DomainSpace trước khi có mô hình kiến trúc 3D đủ điều kiện. Nó không mặc nhiên là Revit Room hoặc MEP Space. Nếu cần tạo Space trong Revit, phải chốt room-bounding/boundaries, levels, phase và vertical extent theo model thực. CAD 2D được đọc đủ nhãn không chứng minh có thể tạo Space tính thể tích hợp lệ. Đây là capability riêng cần integration test và không nằm trong phép nghiệm thu chỉ lập bảng công năng G4.

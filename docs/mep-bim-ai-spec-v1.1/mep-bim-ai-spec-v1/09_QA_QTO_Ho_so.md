# 09 — QA/QC mô hình, khối lượng và hồ sơ

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> Điều hướng: [Mục lục](00_README.md) · [Dữ liệu](03_Mo_hinh_du_lieu.md) · [Bộ nghiệm thu](12_Kiem_thu_Nghiem_thu.md)

## 1. Rule engine và mức kết luận

REQ-023–REQ-026, REQ-045, REQ-053, REQ-054. Rule engine nhận snapshot và version package; không trực tiếp sửa model. Mỗi rule có applicability, required fields, predicate, severity, source và suggested remediation. Domain Core trả PASS, FAIL, NOT_APPLICABLE hoặc NOT_EVALUATED. Không được báo PASS khi thiếu dữ liệu.

Báo cáo luôn có denominator: số phần tử thuộc scope, số áp dụng rule, số đã đánh giá, số không đánh giá và số lỗi. Một model “0 lỗi trên 20% được kiểm tra” không được trình bày như “đạt toàn bộ”.

## 2. Gói quy tắc

| Nhóm | G1 | G5/mở rộng | Bằng chứng |
|---|---|---|---|
| Thông tin | Required, enum, naming, uniqueness, conditional-required | Tính nhất quán giữa các hệ/phần tử | Finding tới field/element/rule |
| Nguồn thiết kế | Mapping thông tin thủ công | So khớp source/model, thiếu thiết bị, kích thước thay đổi | Source revision + region/object |
| Hình học | Chưa cam kết engine clash | Hard clash, clearance, maintenance | Geometry snapshot, contact/distance, ảnh hoặc view |
| Kết nối | Chưa cam kết toàn hệ | Open connectors, wrong domain/system, disconnected subgraph | Connector/edge refs và expected terminal policy |
| Hồ sơ | Coverage/report metadata | View/sheet/tag/schedule profiles | Danh sách thiếu và object refs |
| Thiết kế | Kiểm tra input/đơn vị | Predicate theo method đã duyệt | Method/basis/calculation refs |

## 3. Issue lifecycle

OPEN → TRIAGED → IN_PROGRESS → RESOLVED_PENDING_CHECK → CLOSED. REOPENED khi lỗi trở lại; ACCEPTED_EXCEPTION khi có quyết định chấp nhận ngoại lệ, không đổi thành PASS. Mỗi ngoại lệ có phạm vi, lý do, người duyệt và thời hạn/điều kiện hết hiệu lực.

Issue identity dùng rule_id + occurrence/entity ref + vị trí/field phù hợp; không dựa vào số thứ tự dòng report. Một lần scan mới cập nhật observation, không xóa lịch sử. Không tự close issue chỉ vì scope lần quét mới không chứa phần tử đó.

## 4. Geometry clash và clearance

Broad phase (bounding box) tạo candidates; narrow phase kiểm tra geometry được hỗ trợ. Output phân biệt CANDIDATE, CONFIRMED và UNDETERMINED. Unsupported solid/mesh không tính vào confirmed pass.

ClashProfile có categories, host/link transforms, phase/design options, insulation policy, touching tolerance, exclusions, allowed penetrations, clearance volumes. Hai phần tử chạm tại connector hợp lệ có thể là ngoại lệ theo profile, không đơn giản loại toàn bộ cặp cùng system.

Clearance cho bảo trì dựa vào vùng đã khai báo của thiết bị hoặc rule; không mặc định dùng bounding box thiết bị như toàn bộ khoảng bảo trì. Bằng chứng phải xác định loại va chạm và ngưỡng sử dụng. Tolerance và ngưỡng là cấu hình đã duyệt, không giá trị AI tự nghĩ.

AT-053 gồm box overlap nhưng solid không giao, solid giao thật, tiếp xúc trong tolerance, rotation/mirrored links được hỗ trợ và geometry không hỗ trợ. Golden geometry phải có expected labels.

## 5. Connectivity QA

Đồ thị có node thiết bị/connector và edge vật lý/logical phân biệt. Kiểm tra domain, system, direction/flow khi có semantics, open ends theo danh sách terminal được phép, component disconnected. Sơ đồ điện logic không bị đánh lỗi vì không có ống vật lý. Dùng connector domain và phân loại quan hệ của API làm đầu vào, không suy physical edge chỉ từ một reference hay tọa độ. [S12](15_Nguon_tham_khao.md)

Không suy kết nối chỉ vì hai điểm gần nhau. Mọi rule về “đầu hở” phải biết connector nào được phép là terminal. Không đủ graph/link data trả NOT_EVALUATED. AT-054 dùng tối thiểu 10 tình huống: đoạn nối đúng, gap, connector gần nhưng chưa nối, terminal hợp lệ, wrong domain, disconnected branch và logical electrical.

## 6. QTO profile

### 6.1. Trường bắt buộc

profile_id/version, purpose, scope, categories, phase, design option, host_link_policy, occurrence_policy, grouping keys, quantity fields, unit, rounding, material classification, fittings/insulation policy, unassigned handling, inclusion/exclusion rules, output columns và reviewer.

### 6.2. Quy tắc tính

- Count = số occurrence eligible, không phải số UniqueId liên kết duy nhất trong mọi trường hợp.
- Tổng length/area/volume từ giá trị xác định và unit conversion đúng; giữ giá trị chưa round để tổng hợp.
- Profile định nghĩa “round từng item rồi tổng” hay “tổng rồi round”; mặc định tổng raw rồi round và ghi rõ.
- Fitting count/length, insulation và accessories chỉ được đưa vào khi có rule đo bóc được duyệt; không mặc định cộng chiều dài tương đương.
- Phần tử thiếu classification vào nhóm UNCLASSIFIED và báo count, không bị mất khỏi tổng scope.
- Host/link unloaded, unsupported categories hoặc permissions có thể làm incomplete; báo số thiếu và chặn xuất approved nếu ảnh hưởng phạm vi.
- Mỗi dòng tổng giữ membership của các occurrence để drill-down và đối chiếu. Tổng group phải bằng tổng eligible theo đúng rounding policy.

### 6.3. Fixture QTO đề xuất

FIX-QTO-A có 12 thiết bị host, 5 thiết bị trong một linked model được đặt hai lần, 3 phần tử ở phase loại trừ, 2 phần tử thiếu mã và 4 đoạn tuyến chiều dài xác định. Golden table nêu rõ các tập thành viên; không suy tổng mặc định khi chưa chọn profile. Profile “physical occurrences, include 2 links” đếm 10 linked occurrences; profile “source inventory” đếm 5 với nhãn mục đích khác.

Nghiệm thu: count khớp tuyệt đối; đại lượng liên tục khớp trong tolerance chuyển đổi đã chốt; dòng thiếu dữ liệu/loại trừ được giải thích; CSV/HTML cho tổng giống bảng UI. XLSX export không thuộc G1 và chưa được cam kết ở v1.1; nếu bổ sung phải có scope/task/AT riêng và đối chiếu totals. T-018 sở hữu export G1; T-042 chỉ là hồ sơ Revit.

## 7. Export và thuyết minh

G1 xuất CSV UTF-8 + HTML và manifest. G4 report template thêm cấu trúc thuyết minh và bảng tính có provenance. File output có project, revision, scope, captured_at, source/model version, unit, trạng thái DRAFT/APPROVED, người tạo và người duyệt nếu có.

Mọi trường numeric lấy từ kết quả tính/QTO, không tính lại bằng LLM. Chỗ thiếu giữ placeholder có nhãn “CHƯA CÓ DỮ LIỆU” ở draft; chặn approved nếu required. Phần diễn giải AI được phân biệt với kết quả tool trong audit. Xuất draft không tự gửi/phát hành ra ngoài.

## 8. View, sheet, tag và schedule trong Revit

Gói mở rộng DOC-REVIT-01 sau G4/G5, không thuộc cam kết G1:

1. Đọc template manifest: view type/template, level, scope box, scale, naming, titleblock và schedule definitions.
2. Kiểm tra tên trùng, đối tượng tham chiếu thiếu, các yếu tố visibility phụ thuộc phase/design option/link.
3. Lập ViewSheetPlan: danh sách tạo/cập nhật, vị trí viewport, schedule/filter, tag coverage, phần tự động hóa chưa hỗ trợ.
4. Kỹ sư xem trước; thực thi thành các ChangeSet có ranh giới rõ. Không tự sửa template chung đang dùng ở nơi khác.
5. Kiểm tra số sheet/view, tên, thông số titleblock, nội dung schedule, tag thiếu và phạm vi hiển thị.
6. Render/in thử theo print profile rồi người duyệt kiểm tra chồng chữ, cắt viewport và thông tin thiếu. API trả success chưa đủ nghiệm thu hình thức hồ sơ.

Output package gồm RVT diff, danh mục sheet, PDF thử nếu tích hợp export được hỗ trợ, QA report và manual-review checklist. Task T-042 sở hữu việc chốt support matrix và nghiệm thu gói này khi được đưa vào release; phần ngoài matrix không được quảng cáo là có sẵn.

## 9. Tiêu chí nghiệm thu

AT-023: 4 trạng thái rule đúng. AT-024: issue qua đủ vòng lặp và không close ngoài scope. AT-025: golden quantities khớp. AT-026: export không file dở, không mất Unicode, totals đúng. AT-045: report giữ đúng dữ liệu và trạng thái. AT-053/054: geometry/connectivity có coverage và ca âm tính, không chỉ video minh họa một trường hợp đạt.

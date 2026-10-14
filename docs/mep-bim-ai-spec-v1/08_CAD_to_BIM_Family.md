# 08 — CAD-to-BIM, Family và dựng mô hình

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> Điều hướng: [Mục lục](00_README.md) · [Thiết kế](07_Workflow_thiet_ke_MEP.md) · [QA/QTO](09_QA_QTO_Ho_so.md)

## 1. Phạm vi giao hàng

REQ-046–REQ-054. G5 ưu tiên một loại thiết bị có block rõ ràng, family level-based đã duyệt, trên một tầng. Sau đó mới mở thêm host-based, đường tuyến, fitting, slope hoặc trường hợp không có block. Chế độ MODEL_FROM_DESIGN không tự thay kích thước/giải pháp nguồn để vượt qua lỗi.

G5 baseline: đọc file/profile CAD được chốt, thiết lập transform, đề xuất candidate, duyệt mapping và placement, kiểm tra, so sánh revision. G7 là tuyến MEP tự động thử nghiệm có giới hạn; không phải điều kiện để sử dụng bộ công cụ G1–G6.

## 2. Workflow WF-BIM-01

| Bước | Đầu vào | Xử lý | Deliverable | Điểm chặn |
|---|---|---|---|---|
| B01 Intake | CAD, mặt cắt, legend, sơ đồ, requirements | Đăng ký revisions, kiểm tra thiếu xref/font/unit | CAD IntakeReport | Nguồn không đọc được, thiếu hệ tọa độ |
| B02 Project setup | RTE, level list, coordinate basis | Kiểm tra template, levels, view rules, worksets nếu dùng | SetupPlan và model đã cấu hình theo công cụ được hỗ trợ | Tên trùng, datum không rõ |
| B03 Family preparation | Library + legend + thiết bị nguồn | Chọn family/type, xác minh connector/host | FamilyMapping APPROVED | Family không đạt QA |
| B04 CAD interpretation | Entities, notes, profile | Nhận diện và tạo candidates | CandidateRegister có evidence | Kích thước/cao độ/hệ không rõ |
| B05 Review | CandidateRegister, source view | Kỹ sư sửa/duyệt, tạo RFI khi thiếu | ApprovedMapping + DecisionRegister | RFI critical chưa giải quyết |
| B06 Plan placement | Candidates, transforms, family | Tạo ChangeSet và kiểm tra trước | PlacementPreview | Chưa hỗ trợ host hoặc sai transform |
| B07 Execute | Approved ChangeSet | Tạo phần tử qua adapter | Receipt + source-target mapping | Commit/postcondition không đạt |
| B08 QA | Model/snapshot, scope, rules | Nguồn, hình học, connector, thông tin | QA report và Issues | Lỗi critical chưa xử lý |
| B09 QTO/export | Model đã review, profile | Thống kê và xuất | Draft/approved artifacts | Scope incomplete hoặc stale |

RFI ở đây là bản ghi yêu cầu làm rõ để người dùng xử lý. Ứng dụng không gửi email/tin nhắn cho người khác nếu người dùng chưa thực hiện lệnh gửi riêng.

## 3. CAD inspection contract

Output giữ entity type, handle, layer, block definition/instance path, insertion point, rotation, scale, attributes, geometry, annotation text, xref chain, unit và source revision. Handle chỉ có nghĩa trong revision/nguồn; không dùng handle đơn lẻ làm khóa toàn hệ thống.

Phân biệt model space/paper space, block lồng, block động, xref chưa load và proxy object. Parser không hỗ trợ một loại thì liệt kê unsupported_count cùng các đối tượng; không coi là đã đọc đủ. Chữ không decode được giữ raw + issue.

PDF raster chỉ hỗ trợ đề xuất nhận diện bằng ảnh trong gói tương lai; không cam kết độ chính xác CAD vector. Thông tin hình học nhận từ Revit linked/imported CAD không mặc nhiên đủ toàn bộ block attributes và semantics; bộ đọc CAD riêng chịu trách nhiệm bảo toàn các trường đã cam kết.

## 4. Transform và căn chỉnh

Kỹ sư chọn đơn vị nguồn, đơn vị đích, hướng bắc/rotation cần dùng, level datum và ít nhất 3 điểm kiểm tra không thẳng hàng cho mặt bằng. Transform được version hóa, có ma trận và residual từng điểm.

FIX-CAD-A dùng bản vẽ mm, hình chuẩn đã biết và fixture quay/dịch. Mục tiêu nghiệm thu transform đề xuất sai số vị trí ≤1 mm trên dữ liệu tổng hợp; tolerance dự án thật do BIM Manager chốt. Độ chính xác này là kiểm tra phần mềm, không là lời hứa CAD nguồn chính xác tới 1 mm.

Nếu đơn vị không biết, scale không đều, mirrored block hoặc xref transform chưa được hỗ trợ: đưa vào REVIEW_REQUIRED/UNSUPPORTED, không tạo phần tử. Không lấy Z=0 của mặt bằng làm cao độ thiết bị nếu hồ sơ không quy định.

## 5. Candidate và mapping

| Trường | Nội dung |
|---|---|
| candidate_id | UUID bất biến |
| source_ref | Revision + entity/block path + vùng/ghi chú liên quan |
| proposed_classification | Loại thiết bị/tuyến và các lựa chọn cạnh tranh |
| geometry | Điểm/hướng/tuyến ở hệ tọa độ chuẩn |
| dimensions | Giá trị, unit, origin và trạng thái |
| level/elevation/host | Giá trị xác định hoặc missing_fields |
| system_ref | Hệ thiết kế; không tự tạo hệ dựa vào màu nếu chưa có mapping |
| family_revision/type | Revision cụ thể được đề xuất |
| evidence | Block name, layer, attribute, text, legend match |
| confidence | Điểm dùng để xếp review, không phải xác suất bảo đảm |
| review | Reviewer, quyết định, giá trị sửa, lý do |

Rule nhận diện ưu tiên mapping explicit đã duyệt; AI hỗ trợ ambiguous cases. Không tự thông qua candidate chỉ bằng confidence cao. Trong G5 mọi placement list phải được kỹ sư duyệt; có thể duyệt lô các dòng đủ thông tin với summary rõ ràng.

## 6. Family governance và tạo Family

### 6.1. QA family trước dùng

Kiểm tra category, Revit version, hosting, reference planes, insertion point, orientation, shared parameter GUID, type/instance binding, dimensions, connector domain/position/orientation/shape/size, system classification, electrical/load fields khi áp dụng. Kiểm tra cả hình học và behavior trong test project.

File RFA mới hơn target không được tự downgrade. Khi nâng phiên bản để test, tạo bản sao có revision mới, không overwrite family nguồn. Family có geometry quá nặng được đo và báo theo budget dự án.

Connector domain và quan hệ vật lý/logical phải được kiểm tra theo Revit API trên target lane; không đồng nhất các quan hệ chỉ từ vị trí hình học. [S12](15_Nguon_tham_khao.md)

### 6.2. Tạo Family có kiểm soát

G5 baseline tái sử dụng family chuẩn. Gói mở rộng family creation yêu cầu một template family đã duyệt, danh sách tham số và miền kích thước, cấu trúc connector, type catalog, hình học cần biểu diễn và test plan. Sinh từ mẫu có giới hạn; không nhận lệnh tạo hình học tùy ý vào production.

Đầu ra: RFA mới, revision/hash, parameter manifest, connector manifest, preview ảnh, test report trên ít nhất 3 kích thước biên/giữa hoặc tất cả type nếu ít hơn. SME ký duyệt trước publish library. Tạo family là workflow riêng, không ẩn trong lệnh đặt thiết bị.

## 7. Placement trong Revit

Preflight: target level/host còn tồn tại, family revision đúng, type có sẵn hoặc load được theo plan đã duyệt, location/rotation hợp lệ, required parameter có mapping, không trùng nguồn mapping đang active.

Output: candidate→element refs, tọa độ/hướng đo lại, assigned parameters, receipt, exceptions. Nếu family cần host ngoài support matrix, dừng ở draft. Không tạo generic model thay cho thiết bị MEP rồi báo hoàn thành.

Việc load family là tác động riêng trong ChangeSet; ghi đè type/family tồn tại không mặc định cho phép. Nếu có xung đột tên nhưng hash khác, báo FAMILY_VERSION_CONFLICT để người dùng chọn.

### 7.1. Placement theo lô

Giới hạn PLACEMENT theo file 02 mục 6: ≤200 candidates, ≤500 phần tử đích tạo/sửa đã kê khai và ≤2.000 ô parameter được gán trong mỗi ChangeSet. Không tăng limit để vượt bộ nghiệm thu. AT-050 dùng 200 candidates, mỗi candidate có 15 parameter typed và family/type đã nạp, chia rõ 2 lô ×100 candidates (1.500 ô/lô). Một plan gộp 3.000 ô phải bị SCOPE_TOO_LARGE trước ghi.

UI hiển thị manifest 200 candidate IDs, hai lô và hai mục Undo. Sau lô 1 commit phải chụp snapshot/epoch mới và preview/duyệt lô 2. Mỗi lô có hash, approval, operation và receipt riêng; candidate review không thay approval ghi. Nếu lô 2 lỗi, rollback chỉ lô 2, giữ 100 instances lô 1, báo PARTIAL; không tự retry lô 1. Thu thập số đối tượng/parameter thực đo sau mỗi lô và đối chiếu tổng 200.

## 8. Cập nhật từ revision CAD

1. So sánh hash và entity/mapping theo nguồn.
2. Phân nhóm added, removed, moved, dimension_changed, metadata_changed và ambiguous.
3. Đối chiếu target hiện tại để phát hiện kỹ sư đã sửa model sau lần import.
4. Hiển thị ba trạng thái: nguồn cũ, nguồn mới, model hiện tại.
5. Tạo đề xuất cập nhật. Removed source không tự xóa model; phần tử có thay đổi tay tạo conflict.
6. Duyệt và apply từng ChangeSet; lưu lineage và revision mới.

AT-051 phải có ca entity handle đổi nhưng đối tượng logic giữ nguyên, block giống nhau ở hai xref, source bị xóa và target đã sửa tay.

## 9. Dựng tuyến tự động — G7 có giới hạn

Pilot đề xuất: một tuyến ống gió/ống trên một tầng, các điểm đầu-cuối và cao độ đã xác định, family fitting đã kiểm định, vật cản có geometry hỗ trợ. Support matrix phải ghi rõ branch, slope, transition và routing preference nào được hỗ trợ.

Input: endpoints/connectors, system, size, material, height zone, obstacles, clearance, allowed fittings, forbidden zones, fixed segments và budget tìm kiếm. Hard constraints: kết nối đúng, không xuyên vùng cấm, clearance, slope nếu có, fitting tương thích. Soft objectives: chiều dài, số fitting, dễ thi công theo weights được duyệt.

Output tối đa 3 phương án với các kiểm tra và lý do; nếu không tìm được giải hợp lệ trong budget thì NO_FEASIBLE_ROUTE hoặc SEARCH_BUDGET_EXCEEDED. Không chuyển tuyến vi phạm thành “tốt nhất”. Revit thực thi vẫn cần preview/duyệt; sau tạo phải kiểm tra connector và collision thực tế.

Không bao gồm tự giải toàn bộ hệ thống đa tầng, tối ưu phối hợp mọi bộ môn hoặc tự di chuyển phần tử khác ngoài phạm vi. AT-052 chỉ nghiệm thu đúng support matrix và fixture đã chốt.

## 10. Tiêu chí G5

- Ít nhất 200 instances thuộc các block/type đã chốt, có ground truth vị trí/loại/hướng; thêm ít nhất 30 ca thiếu/ambiguous/unsupported.
- Recognition: precision ≥98%, recall ≥95% trên tập hỗ trợ; báo coverage trên toàn input, không bỏ unsupported khỏi báo cáo tổng.
- 100% candidates thiếu trường critical bị chặn trước placement.
- Placement của danh sách đã duyệt được apply theo lô (mục 7.1), tổng hợp đủ 200 candidates và khớp 100% type/system/parameters; vị trí/hướng trong tolerance fixture (đề xuất 1 mm và 0,1° trên dữ liệu tổng hợp).
- Replay không tạo phần tử trùng; diff revision không xóa/sửa target ngoài plan.
- Số metric là mục tiêu đề xuất, cần đo trên dữ liệu thật để quyết định support matrix cuối cùng.

## 11. SetupPlan và yêu cầu thông tin BIM

REQ-073, T-053, AT-073. G5 bắt đầu từ model người dùng tạo bằng RTE đã chọn và đăng ký binding; tự tạo/lưu file dự án từ xa chưa nằm trong baseline. SetupPlan liệt kê levels, naming, views nền cần thiết theo support matrix, phase, tọa độ và cấu hình thông tin; thay datum/coordinate có tác động lớn phải nêu riêng trước duyệt.

BEP/yêu cầu thông tin phải chốt mục đích sử dụng mô hình, phạm vi bộ môn, mức chi tiết hình học cần biểu diễn, parameter bắt buộc theo loại đối tượng, phân chia model/worksets, tọa độ, quy tắc tên, thời điểm bàn giao và cách nghiệm thu. Không dùng nhãn LOD/LOI đơn lẻ để thay các tiêu chí cụ thể về hình học, connector và dữ liệu.

SetupPlan kiểm tra đối tượng đã có; rerun tạo no-op hoặc conflict review, không tạo trùng level/view theo tên gần giống. Không tự di chuyển toàn mô hình để “căn CAD” khi chỉ cần cập nhật transform tham chiếu.

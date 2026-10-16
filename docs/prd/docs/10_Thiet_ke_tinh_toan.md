> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 10 — Thiết kế và tính toán kỹ thuật

## Information architecture

| Submenu | Tabs con | Dữ liệu đầu vào cần chốt theo MethodVersion |
|---|---|---|
| Điện | Chiếu sáng; Cấp nguồn; Sụt áp | Hình học/phòng, lux mục tiêu và hệ số có nguồn; tải/đồng thời/power factor; tuyến/cáp/điều kiện lắp đặt |
| HVAC | Tải lạnh; Thông gió; Ống gió | Điều kiện thiết kế/tải; occupancy/nguồn gió; lưu lượng/kích thước/vận tốc/tổn thất |
| Cấp thoát nước | Cấp nước; Thoát nước; Bơm | Fixture/demand; lưu lượng/độ dốc/ống; cột áp/tổn thất/đường đặc tính |
| PCCC | Sprinkler; Họng nước; Dự trữ nước | Hazard/design basis; lưu lượng/áp lực/thời gian; nguồn/dự trữ theo tiêu chuẩn được duyệt |

Tên tab xác định phạm vi UI, **không chứng minh đã có 12 engine được nghiệm thu**. P5 chọn một method thực làm vertical slice; các tab chưa có method approved giữ draft/demo badge hoặc unavailable. Bổ sung method khác lặp cùng gate số học/đơn vị/nguồn/SME, không bật đồng loạt.

## Worksheet và AI hai panel

Trái: context dự án/basis, inputs, bảng tính, lỗi tại field, tổng theo đơn vị, Run history, export/report/preview patch khi đủ quyền. Phải: chatbot giải thích theo exact run; citations và proposal diff. Field có source AUTO/MANUAL/INFERRED, revision, unit, confidence nếu applicable, reviewStatus. Unknown khác 0; dấu phẩy thập phân locale được parse thống nhất, không đoán đơn vị từ tên cột.

Draft autosave sau debounce đề xuất800ms, indicator Saving/Saved/Offline/Conflict; server ETag. Add/duplicate/delete row có undo draft trước save, stable row IDs. Calculate chốt draft revision/inputHash, method, basis, policy, equipment catalog; run immutable. Output lưu raw decimal phù hợp precision, display rounding theo ProjectConfig; aggregate raw trước round. Divide by zero/domain error hiển thị field và không ghi đè run tốt trước đó.

## Method contract

MethodVersion chứa input/output JSON schemas, unit dimensions, formula DAG hoặc deterministic implementation hash, supported domain, applicability, assumptions, exclusions, source anchors, rounding/tolerances và fixture suite. Formula source không được lấy từ AI như authority. Baseline có ≥20 golden +10 edge independent cases do SME đối chiếu phép tính khác hoặc tài liệu được phép sử dụng; expected không generate bằng chính implementation cần test. Metamorphic properties (đổi đơn vị bảo toàn kết quả, tăng tải có hướng phù hợp) bổ sung nhưng không thay golden.

DesignMode `DESIGN` có thể xây input từ yêu cầu dự án, `MODEL_FROM_DESIGN` lấy thông số hồ sơ approved để map model; cả hai giữ provenance. Thiếu basis/unknown units/source inference chưa review là blocker cho approved report/patch.

## Proposals, báo cáo và ghi parameter

AI đề xuất `baseDraftRevision, baseInputHash, changes[{rowId,field,old,new,unit,reason,citations}]`. User xem diff rồi Apply input; conflict cũ trả409. Apply chỉ sửa draft, run/report/plan trở thành stale. Không tự rerun, autoapprove hoặc ghi Revit từ message AI.

Report HTML/PDF nếu adapter export hỗ trợ tạo snapshot gắn run/method/basis/input hash, units, assumptions, author và status DRAFT/APPROVED. Baseline bắt buộc HTML+CSV+manifest; PDF là render view cần QA, XLSX export chưa thuộc cam kết. Review hồ sơ nhận report revision, issue theo trang; report cũ không cập nhật khi worksheet đổi.

Map output vào explicit host existing elements bằng approved MappingVersion: source field → allowlisted instance parameter GUID/BuiltIn ref, unit conversion, null policy, domain. Không ghi type parameter, links, computed/read-only params hoặc tạo element trong P5. Preview chốt before/current/after và exclusion reasons; đi qua approval/transaction/recovery chương06. Equipment selection hard constraints trước soft ranking, catalogue version và quyết định kỹ sư lưu rõ; không tự bịa thông số hãng.

## Space schedule và functional program

Trong R2-DESIGN-02, input kiến trúc phải giữ room/space unique refs, boundary, area raw/unit, function label, occupancy và trạng thái unbounded/not enclosed/missing. Đối chiếu label với geometry và source revision; area unknown không biến0. Người dùng xác nhận phân loại công năng và mapping thay vì AI tự duyệt. Fixture phải có không gian chồng, thiếu boundary, linked room và label mâu thuẫn; dữ liệu critical chưa giải quyết chặn method cần chúng.

## Phân kỳ report và việc của SME v2.1

P2 DocumentRegistry chỉ giữ static assets và `calcRunId=null`. P3 viewer/pins review HTML/PDF tĩnh (R2-DOC-06, R2-REVIEW-01/02/03); không cần Worksheet hoặc CalculationRun. P5 R2-REVIEW-04 mới tạo report từ run thật, phụ thuộc W2-DESIGN-04-V, kiểm FK cùng project và hash/provenance. API createReport trước capability P5 trả CAPABILITY_NOT_ENABLED.

SME có task và ngày công riêng trong WBS: input/domain/units oracle,20 golden chia hai bộ10 và10 edge independent, thiết bị hard constraints. Expected outputs không lấy từ engine cần kiểm thử. Technical sign-off tách implementer và có reviewerUserId thực, không chỉ hai role aliases của cùng người.

## Calculation engine Python
Engine nằm trong packages/python/calculation, chạy chính thức qua Python job worker; React worksheets là nhập liệu và hiển thị. Không nhân đôi công thức chuẩn trong TypeScript hoặc C#; main process không thực hiện tính toán dài. P0 PoC UX nhập/paste dùng dữ liệu synthetic, không nghiệm thu engineering output. P5 vẫn cần SME independent golden, immutable run và preview/approval khi ghi Revit.

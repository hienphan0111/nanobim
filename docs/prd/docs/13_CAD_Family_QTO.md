> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 13 — CAD → BIM, Family và QTO

## CAD workflow

1. **Nguồn & đơn vị:** file/revision/hash, parser support matrix, layer/entity/xref coverage, unit explicit. Unsupported entities/missing xrefs hiện counts, không bỏ qua để báo complete.
2. **Tọa độ & định hướng:** ít nhất control-point fixture theo transform được chọn, scale/rotation/translation/level/elevation; residual/tolerance do SME duyệt. Shared/project coordinates và linked transform phải explicit.
3. **Family mapping:** layer/block/symbol/type → FamilyRevision/type; host/connectors/units/lane và approved QA. Missing/ambiguous cần người chọn; confidence không tự cấp approval.
4. **Candidate preview:** list/filter/viewport, source handles, transform/family refs, evidence, manual accept/reject/edit. Approved candidates tạo placement plan, không placement ngay vì đã click preview.

Revision diff ba chiều so CAD cũ, CAD mới và Revit hiện tại, giữ source↔element nhiều-nhiều. New/moved/removed/unchanged/manual-conflict/ambiguous phải phân biệt; phần tử đã sửa tay không tự overwrite/delete. Project setup (levels/templates/coordinates/naming) là plan/profile riêng có no-op/conflict tests, không dùng giới hạn parameter patch để chứng nhận setup.

## Family Catalog

Filter kết hợp catalog + type + tên; category là phân loại Revit khác catalog thương mại/nội bộ và khác family/type. Search normalized không phân biệt hoa/thường, vẫn giữ tên gốc; type options chỉ trong catalog/revision khả dụng. Đổi catalog làm reset type không hợp lệ có thông báo, không giữ bộ lọc ẩn. Detail: preview, category, types, host, connectors, parameters/units, license, file hash, supported Revit lane, QA status và usages.

QA trên sandbox kiểm load/migrate theo lane, geometry/parameter domain, host requirements, connector type/orientation/size, invalid solids, nested content và size/performance. New FamilyRevision không tự load production hoặc đổi CAD binding. Mapping upgrade tạo version, invalidates candidates/plans; original RFA/template giữ nguyên.

## QTO

QtoRun pin snapshot, scope, quantity profile, mapping, basis, rounding và completeness. Membership theo ElementOccurrence (host + link instance path + uniqueId), tránh double-count repeated links. Length/area/volume/count không cộng chung; row groups có unit nhất quán. Raw quantity lưu riêng display rounded, aggregate raw rồi round output.

List filters discipline/floor/system/category/search chỉ ảnh hưởng view. Export chọn rõ “các dòng đang lọc” hoặc “toàn bộ run”; manifest ghi filterHash/scope/count/exclusions và source snapshot. CSV UTF-8, escape separator/newline và neutralize formula-leading text; HTML export escape user data. Write temp → verify → atomic rename, disk-full không để final file hoàn chỉnh giả. Baseline chưa hứa XLSX export; workbook ingestion là chức năng khác.

P3 dùng quantities từ validated snapshot parameters; geometry/connectivity derived và đối chiếu nhiều run ở P6 cần method/performance riêng. Unknown/partial quantity hiện missing/excluded, không tự0. Drill-down tổng tới phần tử gốc và mở location qua same target validation.

## Admission và worksharing bổ sung

R2-QTO-03 dùng cùng EstimateGeometry/GeometryBudgetPolicy ở chương09: default View/Level/System/Selection, ALL_MODEL có estimate solids/connectors và confirmation. QTO parameter-only P3 không bị áp geometry limits nhưng vẫn có scope/coverage/quota riêng.

Placement R2-CAD-04 thực hiện preflight worksharing toàn existing effect-set ở chương06; lock hoặc Reload Latest blocker từ chối nguyên lô, không skip candidate bị khóa. Batch2 luôn re-snapshot/revalidate sau batch1. Các task CAD parser, placement và diff3 chiều được tách thành phần nhỏ có fixture và error riêng trong WBS v2.1; SME chuẩn bị control points/tolerance riêng trước contract transform.

# 14 — Quyết định mở, biểu mẫu giao việc và nghiệm thu

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> [Mục lục](00_README.md) · [Tiến trình](11_Backlog_va_ke_hoach.md) · [Kiểm thử](12_Kiem_thu_Nghiem_thu.md)

## 1. Decision register

Các dòng “chưa chốt” là điểm phải ra quyết định trước gate tương ứng, không phải lý do bỏ dở bộ spec. Người phụ trách ghi quyết định thực, ngày và bằng chứng; không giữ một lựa chọn giả định như cấu hình production.

| ID | Quyết định | Đề xuất hiện tại / dữ liệu còn thiếu | Owner | Trước gate |
|---|---|---|---|---|
| DEC-01 | Target Revit/build/Windows đầu tiên | Revit 2025/.NET 8 chỉ là tham chiếu; PO/REV chốt exact major/build/runtime/OS từ nhu cầu và PoC; danh sách hỗ trợ sản phẩm nằm riêng ở DEC-19 | PO + REV | G0 |
| DEC-02 | Nhiệm vụ pilot | Kiểm tra và chuẩn hóa thông tin MEP + QTO; chọn một bộ môn/model | PO + SME | G0 |
| DEC-03 | Parameter schema | Cần GUID/built-in IDs, category binding, naming và enum thực | BIM Manager | G0 |
| DEC-04 | Template/BEP/yêu cầu thông tin | Cần RTE, quy tắc model, level/coordinate/phase, mục tiêu chi tiết hình học và thông tin | BIM Manager | G0/G5 |
| DEC-05 | Quyền dùng nguồn | Ai sở hữu video/CAD/family/tiêu chuẩn/bảng tính; dùng nội bộ hay thương mại | PO | Trước import thực và G6 |
| DEC-06 | Bộ căn cứ dự án | Cần danh sách tài liệu, phiên bản, phạm vi và người xác nhận; chưa mặc định QCVN/TCVN nào | SME | G2/G4 |
| DEC-07 | Hạ tầng/egress/provider | Local hay server, nguồn nào được gửi AI/OCR/video, ngân sách | PO + OPS | G2 |
| DEC-08 | Phương pháp tính đầu tiên | Chọn một bảng tính thực đã dùng, người xác minh và tolerance | SME | G4 |
| DEC-09 | CAD support matrix | DWG/DXF versions, block/xref/proxy, parser và quyền phân phối | CAD + PO | G5 |
| DEC-10 | Family pilot | Loại thiết bị, hosting, connectors, type/size phạm vi | REV + SME | G5 |
| DEC-11 | QTO profile | Host/link occurrences, phase, rounding, fittings/insulation, đơn vị | SME + QS/BIM Manager | G1 |
| DEC-12 | Chính sách approval | Vai trò duyệt theo risk; G1 mặc định xem trước mọi patch | PO + TL | G1 |
| DEC-13 | Ngân sách hiệu năng theo thao tác/gate | D-57 và bảng file 12: workload/hash, máy, target, cách đo, owner; G0 chốt kế hoạch, G1 chốt core/QTO, G2 ingestion/RAG, G5 CAD/placement/geometry/connectivity; TBD chặn đúng gate liên quan | TL + QA | G0/G1/G2/G5/G6 |
| DEC-14 | MVP team và năng lực | Vai trò kiêm nhiệm, thời lượng khả dụng, người review độc lập | PO | G0 |
| DEC-15 | Lưu giữ/backup/xóa | Chính sách khách hàng, RPO/RTO, dữ liệu nhạy cảm | OPS + PO | G6 |
| DEC-16 | Host MCP/protocol | Chọn ít nhất một host/version thực, pin SDK/protocol | AI + TL | G3 |
| DEC-17 | Gói hồ sơ/family generation | Bật/tắt G5-EXT và G7-EXT trong release nào | PO + SME | Trước giao task EXT |
| DEC-18 | Khách hàng pilot và giá bán | Chưa xác định; đo chi phí/value trước quyết định giá | PO | G6 |
| DEC-19 | Danh sách phiên bản Revit hỗ trợ G1/G6 | Đề xuất G1 một major và các build được liệt kê; G6 giữ lane G1 hoặc bổ sung lane có installer/core/feature regression riêng. Cần PO ký danh sách cụ thể, không suy từ inventory máy; T-058/T-007/T-048 sở hữu | PO + REV + QA | G0 (G1 list), trước G6 (release list) |
| DEC-20 | Skill Studio trong phạm vi sản phẩm | Đề xuất v1.1 đưa UI-13/REQ-074/T-055/AT-074 vào G2; soạn/publish procedure và skill dùng tool đã hỗ trợ, Rule/Method mới vẫn qua development gate. Chưa có chữ ký ScopeBaseline | PO + KB + SME | Trước giao T-055/G2 |
| DEC-21 | Ranh giới D08/D09 ở G4 | Chọn phương án đặc tả v1.1: gán dữ liệu vào model có sẵn bằng PARAMETER_PATCH; không hình học và không phụ thuộc G5. D09 report draft, hồ sơ Revit thuộc G5-EXT; PO ký trước giao G4 | PO + TL + SME | Trước giao T-056/G4 |
| DEC-22 | Protocol thống kê pilot | Khóa ghép cặp, learning effect, fail/bỏ dở, IQR và CI95% của median trước đo; cách resample theo người nếu cần. Median và cận dưới CI ≥25% mới kết luận đạt mục tiêu; thiếu độ chính xác giữ kết luận chưa đủ bằng chứng | PO + QA | Trước thu số liệu T-050/G6 |

## 2. Biểu mẫu ScopeBaseline

- Scope version / ngày / PO:
- Project pilot / bộ môn / mode:
- Revit target đầu tiên (DEC-01), danh sách major/build hỗ trợ G1 và G6 (DEC-19), Windows/runtime/máy test và bằng chứng từng lane:
- Feature flags và support matrix:
- Nhóm công cụ đưa vào release:
- Input files và quyền sử dụng:
- Bộ basis/rule/family/template versions:
- Người làm, người review, người ký gate:
- Ngoài phạm vi phải công bố:
- Target metrics, workload/hash, fixtures, AT bắt buộc và budgets/owner/deadline từng gate theo DEC-13:
- Skill Studio G2 (DEC-20), ranh giới G4 (DEC-21), giới hạn batch/Undo và protocol pilot (DEC-22):
- Các DEC còn mở, owner và hạn cần chốt:

Một baseline không đầy đủ được giữ DRAFT. Không dùng DRAFT để quảng cáo năng lực thương mại.

## 3. Biểu mẫu Feature/Task Card

| Trường | Cần ghi |
|---|---|
| Task ID, Requirement IDs | ID đúng registry |
| Người dùng và nhu cầu | Ai, làm gì, vấn đề hiện tại |
| Input | File/version/scope/unit/permission |
| Preconditions | Điều kiện để chạy và khả năng adapter cần |
| Happy path | Các bước quan sát được |
| Negative/edge paths | Thiếu dữ liệu, sai quyền, stale, crash, unsupported |
| Output | Trường dữ liệu, artifact, model effect |
| Acceptance | AT IDs + kết quả expected có số liệu/đáp án |
| Dependencies | Task/package/gate |
| Evidence | Build, fixture hash, actual report/diff/log/video cần có |
| Out of scope | Khả năng chưa hỗ trợ |
| Owner/reviewer/estimate | Người chịu trách nhiệm, ngày công sau refinement |

### Ví dụ đã điền ở mức minh họa

Task T-013, REQ-015: kỹ sư muốn bổ sung mã hệ thống cho 20 thiết bị thiếu dữ liệu. Input là snapshot 20 elements và rule package đã duyệt. Parameter GUID thực tế phải lấy từ DEC-03; không đặt GUID giả trong production. Kết quả là bảng before/after, 2 dòng read-only bị loại có lý do, 18 dòng đủ điều kiện và tác động receipt metadata. Chưa ghi model. Nếu user bỏ 1 dòng thì tạo plan/hash mới; AT-015 kiểm chứng không dùng được approval cũ. Số lượng trên là dữ liệu ví dụ cho một test case, không mô tả dự án thật của người dùng.

## 4. RuleCard

- Rule ID/version/title/owner:
- Mục đích và phạm vi category/system/project:
- Applicability và trường required:
- Logic kiểm tra ở dạng nghiệp vụ xác định:
- PASS/FAIL/NOT_APPLICABLE/NOT_EVALUATED:
- Severity và lý do:
- Căn cứ với revision/anchor:
- Suggested action/value và nguồn derivation:
- Trường hợp ngoại lệ:
- Golden/negative cases và đáp án:
- Reviewer, approval, ngày hiệu lực trong project:
- Điều kiện làm stale hoặc thu hồi:

Quy tắc đặt tên là quy tắc nội bộ cho đến khi có căn cứ khác; không tự ghi là yêu cầu pháp lý.

## 5. CalculationMethod Card

- Method ID/version/bộ môn/phạm vi:
- Căn cứ, giả thiết, loại trừ:
- Bảng inputs: field, meaning, type, unit, domain, required, source:
- Công thức/thứ tự bước/bảng tra/nội suy:
- Intermediate values cần review:
- Bảng outputs: field, unit, rounding, tolerance:
- Missing/out-of-domain behavior:
- 20 golden +10 edge cases và người tính độc lập:
- Review và phê duyệt:
- Thay đổi so với version trước và regression:

Không điền chỉ “đúng theo tiêu chuẩn”. Cần chỉ tài liệu/điều khoản/phương pháp và điều kiện áp dụng cụ thể.

## 6. ProcedureCard từ video

- Source video revision và mốc bắt đầu/kết thúc:
- Revit version/giao diện trong bài:
- Mục đích, input files, required permissions:
- Từng bước: hành động → dấu hiệu thành công → ảnh/mốc nguồn:
- Điều kiện trước và sau từng bước quan trọng:
- Ngoại lệ và cách xử lý:
- Output và cách nghiệm thu:
- Reviewer và phần chưa chắc chắn:
- SkillVersion/procedure revision, content_hash, tool dependency versions, regression run và publication record (file 16):

## 7. CAD Mapping / Family Card

CAD profile: source revision, entity type, block/layer/attribute rule, geometry transform, required fields, ambiguity handling, source-target identity, tolerance, supported parser/version.

Family profile: family revision/hash, target Revit, category, host, insertion/orientation, parameter GUID/type/unit, connectors/domain/dimensions, type catalog, performance, usage examples, QA evidence/reviewer.

Placement candidate: proposed family/type/system/level/elevation/host, evidence cho từng critical value, missing fields, reviewer changes, final mapping version. Không dùng một điểm confidence tổng để thay các trường evidence.

## 8. RFI / yêu cầu làm rõ

- RFI ID/project/source revision:
- Vấn đề và vị trí chính xác:
- Các hồ sơ đang mâu thuẫn hoặc dữ liệu thiếu:
- Tác động tới model/calc/report:
- Câu hỏi cụ thể cần trả lời:
- Đề xuất lựa chọn, nếu có, gắn giả thiết:
- Người phụ trách, trạng thái, hạn phản hồi:
- Câu trả lời và tài liệu/decision dùng làm căn cứ:
- Các outputs cần cập nhật hoặc làm stale:

Tạo RFI record không đồng nghĩa gửi ra ngoài. Gửi phải là hành động người dùng có chủ đích ở chức năng tích hợp tương lai.

## 9. Test evidence và sign-off

### Một test result

AT/subcase, build/hash, environment, fixture/hash, actor/role, preconditions, thao tác, expected, actual, status, screenshots/log/model diff/receipt, defect IDs, người chạy, người review, thời điểm.

### Một gate sign-off

Gate, ScopeBaseline, package versions, AT summary gồm blocked/not-run, critical/high defects còn mở, deviations và người chấp nhận, performance/quality report, deployment limitations, PO/TL/SME/QA/OPS cần ký theo gate, quyết định GO/NO-GO và lý do.

Không để chữ ký mẫu hoặc ô trống bị hiểu là đã phê duyệt. Trạng thái mặc định của mọi mẫu là CHƯA THỰC HIỆN.

## 10. Risk register ban đầu

| Risk | Dấu hiệu | Giảm thiểu cụ thể | Owner |
|---|---|---|---|
| API/version không tương thích | Add-in không load hoặc hành vi khác build | PoC + version matrix trước G1 | REV |
| Ghi nhầm model/scope | Active document/selection đổi | Binding/session/scope hash, preflight, AT-006/015 | REV |
| Crash tạo ghi trùng | Timeout sau commit | Receipt + reconciliation, không retry ghi mù | REV + DATA |
| CAD nguồn không đủ semantics | Layer lẫn, xref thiếu, cao độ không có | Support matrix, evidence, RFI, review trước placement | CAD + SME |
| Phương pháp tính sai hoặc ngoài phạm vi | Golden mismatch/missing input | SME độc lập, method domain, test edge | SME |
| RAG dẫn sai phiên bản | Source cùng tên, lỗi OCR | Revision anchors, basis filter, review số/công thức | KB + AI |
| Chi phí AI vượt kỳ vọng | Nhiều lượt/ingest video dài | Budget, usage metrics, cache đúng quyền | AI + PO |
| Rò dữ liệu khách hàng | Index/cache/citation thiếu tenant | ACL ở mọi boundary, negative suite | OPS |
| Scope phình to | Tool chưa ổn đã thêm routing toàn hệ | Gate, feature flags, PO ưu tiên | PO |
| Thiếu dữ liệu đánh giá | Chỉ có demo một file | T-004…T-006, gold manifests trước nghiệm thu | QA + SME |
| Quyền dùng dữ liệu không rõ | Video/family/standard từ bên khác | Rights register trước ingest/thương mại | PO |
| Chất lượng family không đủ | Hình đúng nhưng connector sai | QA behavior trước publish | REV + SME |

Mức xác suất/tác động tài chính chưa được ước lượng vì chưa có dữ liệu pilot. Review risk register ở mỗi gate, thêm trigger đo được thay vì gắn điểm rủi ro giả định như số liệu thực.

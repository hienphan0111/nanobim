# 01 — PRD, phạm vi và danh mục yêu cầu

> Phiên bản 1.1 · 12/10/2026 · [Mục lục](00_README.md) · [Ma trận truy vết](13_Ma_tran_truy_vet.md)

## 1. Vấn đề sản phẩm

Người dùng thực hiện thiết kế MEP và dựng BIM từ CAD bằng nhiều công cụ rời, nhiều bước nhập lại dữ liệu và kiểm tra thủ công. Kiến thức nằm trong video, bản vẽ mẫu, tiêu chuẩn/quy chuẩn và bảng tính. Sản phẩm cần giảm thao tác lặp lại, tăng khả năng truy nguồn và giữ chất lượng kỹ thuật khi mở rộng tự động hóa.

## 2. Mục tiêu

1. G1 tạo giá trị bằng kiểm tra, chuẩn hóa thông tin và QTO ngay trong Revit.
2. G2–G3 giúp tra đúng kiến thức và thực hiện workflow bằng ngôn ngữ tự nhiên có kiểm soát.
3. G4–G5 áp dụng vào một lát cắt thiết kế và một lát cắt CAD-to-BIM có bộ nghiệm thu độc lập.
4. G6 có nền tảng vận hành nhiều khách hàng, bảo vệ dữ liệu và đo được giá trị.
5. G7 nghiên cứu tự động dựng tuyến và tạo Family theo mẫu khi nền tảng đã ổn định.

Không đặt mục tiêu phát triển một LLM nền tảng, tự động thiết kế toàn bộ mọi bộ môn ngay lần đầu, hoặc tự kết luận tuân thủ mọi quy định Việt Nam chỉ từ việc đọc tài liệu.

## 3. Người dùng và quyền quyết định

| Vai trò | Nhu cầu | Quyết định chịu trách nhiệm |
|---|---|---|
| BIM Manager / PO | Chuẩn hóa, phạm vi, nghiệm thu, ưu tiên | Quy tắc thông tin, mức tự động hóa, release scope |
| Kỹ sư thiết kế / SME | Cơ sở thiết kế, tính toán, lựa chọn | Phương pháp, giả thiết, căn cứ và kết quả kỹ thuật |
| Modeler | Dựng và bổ sung thông tin đúng hồ sơ | Thao tác trong phạm vi giao việc, báo thiếu/mâu thuẫn |
| Reviewer / QA | Đánh giá độc lập | Pass/fail, ngoại lệ, chấp nhận deliverable |
| Admin / OPS | Cài đặt, quyền, dữ liệu, hỗ trợ | Chính sách hệ thống và vận hành; không tự thay chuyên gia thiết kế |

## 4. Phạm vi theo chặng

| Chặng | Giao hàng | Chưa cam kết tại chặng này |
|---|---|---|
| G0 | Scope/ADR/dữ liệu chuẩn/PoC | Sản phẩm production |
| G1 | Core Revit, thông tin, preview/apply, QTO, CSV/HTML; một major Revit theo DEC-01/DEC-19 | Agent, DWG tự dựng, XLSX export, nhiều bản Revit chưa có lane nghiệm thu |
| G2 | Kho kiến thức, ingestion, citations, đánh giá; Skill Studio soạn/review/test/publish | AI tự duyệt nguồn, tự đăng ký tool hoặc chạy mã sinh tự do |
| G3 | Một agent, workflow, MCP host đã test | Mọi MCP host, công cụ chạy mã tự do |
| G4 | Một method thực, basis, equipment/report draft; gán parameter vào phần tử có sẵn | Tạo FamilyInstance/Room/Space/tuyến/hệ MEP; toàn bộ gói tính và phát hành tự động |
| G5 | CAD block→Family trong support matrix, QA/diff | Mọi bản CAD bất kỳ, hình học không hỗ trợ |
| G5-EXT | DOC-REVIT-01 nếu được chọn | Không mặc định là điều kiện G5 core |
| G6 | Tenant, vận hành, entitlement, pilot thương mại | Cloud authoring Revit toàn phần hoặc nền tảng bán hàng hoàn chỉnh |
| G7 / G7-EXT | Routing/family generation có giới hạn | Tối ưu toàn bộ công trình tự động |

“Chặng đầy đủ” là mốc phải nghiệm thu toàn yêu cầu. Một số nền tảng của yêu cầu G6 đã có bản local ở G1. EXT là chức năng chỉ trở thành MUST khi được bật trong ScopeBaseline; không được quảng cáo là đã hỗ trợ khi chưa qua test.

## 5. Quy tắc đọc yêu cầu

- MUST / “phải”: bắt buộc khi giao phạm vi chặng đó.
- SHOULD / “nên”: có thể thay bằng phương án khác với ADR, bằng chứng và người duyệt.
- TARGET / “mục tiêu đề xuất”: ngưỡng thử nghiệm chốt tại G0/gate liên quan, chưa có kết quả đo.
- BLOCKED: thiếu quyết định/dữ liệu critical; được tiếp tục công việc độc lập, không đoán dữ liệu để vượt gate.
- Chưa có tính năng, test suite hoặc bộ dữ liệu nào được coi là đã triển khai chỉ vì có trong spec này.

## 6. Danh mục yêu cầu

### 6.1. Dữ liệu, phạm vi và cấu hình

| ID | Yêu cầu bắt buộc trong phạm vi chặng | Chặng đầy đủ | Chủ trì |
|---|---|---|---|
| REQ-001 — Chế độ dự án | Phải lưu DESIGN hoặc MODEL_FROM_DESIGN và hiển thị trước tác vụ; đổi mode có audit. | G1 | PO |
| REQ-002 — Phạm vi xác định | Mọi tool Revit phải nhận scope bất biến; selection trống không mở rộng thành toàn mô hình. | G1 | REV |
| REQ-003 — Phân quyền vai trò | Phải kiểm tra role và project membership ở service/adapter; role quản trị tài khoản không tự cấp duyệt thiết kế. | G6 | OPS |
| REQ-004 — Cấu hình có phiên bản | Cấu hình đã publish bất biến, thể hiện giá trị effective và nguồn ghi đè. | G1 | DATA |
| REQ-005 — Nguồn gốc dữ liệu | Giá trị phải giữ origin và review status độc lập; nguồn suy luận không được đổi thành nguồn trích xuất. | G2 | DATA |
| REQ-006 — Định danh model/phiên | Ghi model phải ràng buộc binding, session, process và active document; Save As/copy được xử lý lineage. | G1 | REV |
| REQ-007 — Đơn vị và locale | Phải chuyển đổi typed quantities qua adapter; null khác 0 và locale không làm đổi ý nghĩa số. | G1 | DATA |
| REQ-008 — Đồ thị kết nối | Phải biểu diễn connector/edge có loại vật lý hoặc logic và provenance. | G5 | REV |
| REQ-009 — Phiên bản nguồn | File gốc/revision phải bất biến, có hash và lineage; nguồn mới không ghi đè căn cứ cũ. | G2 | KB |
| REQ-010 — Cấu hình đa khách hàng | Template, rule, family và nguồn riêng phải được tách theo tenant/project. | G6 | DATA |

### 6.2. Revit và công cụ nền tảng

| ID | Yêu cầu bắt buộc trong phạm vi chặng | Chặng đầy đủ | Chủ trì |
|---|---|---|---|
| REQ-011 — Cài đặt tương thích | Installer phải kiểm tra đúng Revit/build hỗ trợ, gỡ sạch thành phần ứng dụng và bảo toàn Add-in khác. | G1 | REV |
| REQ-012 — Ngữ cảnh Revit API | Mọi thao tác API phải chạy trong ngữ cảnh hợp lệ; background chỉ xử lý DTO. | G1 | REV |
| REQ-013 — Snapshot nhất quán | Snapshot nhiều lượt phải phát hiện model đổi giữa chừng và không được dùng như COMPLETE. | G1 | REV |
| REQ-014 — Định danh parameter | Map bằng GUID/built-in identity hoặc binding tường minh; kiểm tra type/unit/read-only. | G1 | REV |
| REQ-015 — Preview bất biến | Mọi ghi phải có before/after, scope, tác động metadata và plan hash; sửa plan làm mất hiệu lực duyệt cũ. | G1 | REV |
| REQ-016 — Approval đúng phạm vi | Approval phải gắn người có quyền, hash, thời hạn và policy; không được Agent tự cấp. | G1 | REV |
| REQ-017 — Ghi atomic | Một ChangeSet trong giới hạn phải all-or-nothing; không báo success khi commit Pending hoặc verification chưa rõ. | G1 | REV |
| REQ-018 — Worksharing và link | Phải kiểm tra editability thực; không viết link hoặc tự checkout cả workset/Sync để vượt lỗi. | G1 | REV |
| REQ-019 — Chống ghi trùng/phục hồi | Operation replay phải trả kết quả logic cũ hoặc đối chiếu; crash sau commit không tạo ghi lần hai. | G1 | REV |
| REQ-020 — Undo và stale | Undo/Redo phải được phát hiện, làm stale kết quả liên quan và không tự chạy lại job đã Undo. | G1 | REV |
| REQ-021 — Hủy và tiến độ | Phải hủy ở điểm an toàn, phân biệt trước commit/sau commit và báo rõ partial của workflow nhiều lô. | G1 | REV |
| REQ-022 — Lỗi chuẩn | Mọi lỗi phải có code, scope, retry policy và hành động đề xuất; timeout ghi không đồng nghĩa rollback. | G1 | TL |
| REQ-023 — Rule kiểm tra thông tin | Rule engine phải phân biệt PASS/FAIL/NOT_APPLICABLE/NOT_EVALUATED và báo coverage. | G1 | DATA |
| REQ-024 — Vòng đời issue | Issue phải giữ lịch sử, ngoại lệ và kết quả kiểm tra lại; quét scope hẹp không tự close issue ngoài scope. | G1 | DATA |
| REQ-025 — QTO có thể đối chiếu | Mọi dòng tổng phải có occurrence membership, profile, units, exclusions và completeness. | G1 | DATA |
| REQ-026 — Xuất dữ liệu nhất quán | Export giữ Unicode, scope/versions/totals và không để file final dở hoặc thực thi công thức từ dữ liệu. | G1 | REV |

### 6.3. Kho kiến thức, Agent và MCP

| ID | Yêu cầu bắt buộc trong phạm vi chặng | Chặng đầy đủ | Chủ trì |
|---|---|---|---|
| REQ-027 — Nhập PDF và OCR | Pipeline phải giữ page/table context, chỉ ra trang lỗi và đưa số/công thức khó đọc vào review. | G2 | KB |
| REQ-028 — Video thành procedure | Video phải có transcript thời gian, keyframe và procedure có input/steps/outputs/exceptions. | G2 | KB |
| REQ-029 — Bảng tính thành method draft | Phải kiểm kê formula/named ranges/units/external links; không dùng cached value như bằng chứng tính lại. | G2 | KB |
| REQ-030 — Duyệt tri thức | Nguồn và rule phải có review/publish status; file mới upload không tự là căn cứ production. | G2 | KB |
| REQ-031 — Truy hồi theo quyền | ACL phải lọc trước retrieval và kiểm tra lại trước trả chunk/citation, kể cả cache. | G2 | AI |
| REQ-032 — Dẫn nguồn chính xác | Mọi anchor phải mở đúng revision/page/time/cell; claim quyết định phải có nguồn hoặc gắn giả định. | G2 | AI |
| REQ-033 — Căn cứ đúng dự án | Retrieval phải theo bộ căn cứ được chọn và xử lý nguồn mâu thuẫn/hết phạm vi. | G2 | AI |
| REQ-034 — Phản hồi có kiểm soát | Feedback tạo proposal, phân loại lỗi và regression; không tự sửa rule/model production. | G2 | KB |
| REQ-035 — Agent có giới hạn | Agent phải dùng workflow/tool đã đăng ký, theo dõi checkpoint và dừng ở điểm cần quyết định. | G3 | AI |
| REQ-036 — Không bịa đầu vào | Thiếu dữ liệu hoặc bằng chứng critical phải được nêu rõ, không tự điền thành dữ liệu đã duyệt. | G3 | AI |
| REQ-037 — Đăng ký công cụ | Catalog phải có version/capability/risk/schema; cùng logic được tái sử dụng từ UI/Agent/MCP. | G1 | TL |
| REQ-038 — Hợp đồng đầu vào/ra | Mọi request/result phải validate schema, units, correlation và pagination đúng snapshot. | G1 | TL |
| REQ-039 — MCP không vượt policy | MCP phải ánh xạ cùng tool, quyền và lỗi; host ngoài danh sách test không được hứa hỗ trợ. | G3 | AI |
| REQ-040 — Hạn mức và provider | Phải giới hạn model turns/tool calls/time/cost estimate và chỉ dùng provider allowlist. | G2 | AI |

### 6.4. Thiết kế, CAD, Family và QA

| ID | Yêu cầu bắt buộc trong phạm vi chặng | Chặng đầy đủ | Chủ trì |
|---|---|---|---|
| REQ-041 — Công năng từ kiến trúc | Space schedule phải giữ boundary, area, function và trạng thái thiếu; đối chiếu label với geometry. | G4 | SME |
| REQ-042 — Cơ sở thiết kế | Basis phải có nguồn, giả thiết, phương pháp và người duyệt; bản approved bất biến. | G4 | SME |
| REQ-043 — Phép tính xác định | Method phải có input domain/unit/formula/version/golden cases; tính độc lập LLM. | G4 | SME |
| REQ-044 — Lựa chọn thiết bị | Catalog version và hard constraints phải được giữ; AI không tạo thông số hoặc tự chốt lựa chọn. | G4 | SME |
| REQ-045 — Thuyết minh có nguồn | Report lấy số từ run/model/QTO, giữ missing/stale và chặn approved khi thiếu critical. | G4 | SME |
| REQ-046 — Đọc CAD có coverage | Parser phải khai báo đơn vị/entity/xref hỗ trợ và báo unsupported/missing, không coi file đọc một phần là đầy đủ. | G5 | CAD |
| REQ-047 — Transform có kiểm chứng | Transform phải version hóa và kiểm tra control points; đơn vị/scale chưa biết chặn placement. | G5 | CAD |
| REQ-048 — Mapping có bằng chứng | Candidate giữ source/evidence/missing fields và review; confidence không tự cấp quyền đặt. | G5 | CAD |
| REQ-049 — Family được kiểm định | Chỉ family revision đúng target/host/connector/parameter đã QA mới dùng tự động. | G5 | REV |
| REQ-050 — Placement đúng và không trùng | Placement plan phải tạo đúng type/location/system/parameters và mapping nguồn, có idempotency. | G5 | REV |
| REQ-051 — Diff revision CAD | So sánh nguồn cũ/mới/model hiện tại và không tự xóa hoặc ghi đè chỉnh sửa tay. | G5 | CAD |
| REQ-052 — Tuyến tự động có ràng buộc | Trong G7, route chỉ được đề xuất khi hard constraints/support matrix đạt; hết budget trả không có giải. | G7 | CAD |
| REQ-053 — Clash phân biệt candidate/confirmed | Phải dùng kiểm tra hình học phù hợp sau broad phase, báo unsupported và coverage. | G5 | REV |
| REQ-054 — Kiểm tra kết nối đúng semantics | Physical/logical, expected terminal và system domain phải được phân biệt trong QA. | G5 | REV |

### 6.5. Trải nghiệm, vận hành và chất lượng

| ID | Yêu cầu bắt buộc trong phạm vi chặng | Chặng đầy đủ | Chủ trì |
|---|---|---|---|
| REQ-055 — UI bám bối cảnh | UI phải hiển thị đúng model/mode/scope và cho tìm phần tử từ bảng kết quả. | G1 | REV |
| REQ-056 — Lọc và phạm vi tách biệt | Sort/filter bảng không tự thay scope ghi/export; muốn dùng filtered rows phải tạo scope mới. | G1 | REV |
| REQ-057 — Tiếng Việt và khả năng sử dụng | UI hỗ trợ Unicode, bàn phím, dấu phân cách rõ và Windows scaling đến 200%. | G1 | REV |
| REQ-058 — Offline và suy giảm | Core tools hoạt động offline trong quyền cache; mất AI không làm Add-in/Revit mất chức năng nền. | G1 | REV |
| REQ-059 — Audit có đối chiếu | Mọi thay đổi phải truy được actor/approval/plan/tool/model/result; lịch sử không tự sửa/xóa qua UI thường. | G1 | TL |
| REQ-060 — Cách ly tenant mọi đường | DB/files/index/cache/jobs/citations/export phải tôn trọng tenant/project hiện tại. | G6 | OPS |
| REQ-061 — Secrets và egress | Keys không nằm trong DLL/plaintext/log/prompt; dữ liệu gửi provider đúng policy. | G2 | AI |
| REQ-062 — Chống chỉ dẫn từ tài liệu | Nội dung nguồn không được đổi quyền, gọi tool trái phép hoặc gửi dữ liệu ngoài scope. | G3 | AI |
| REQ-063 — Khôi phục dữ liệu | Phải backup và restore được application data, ACL và sources; index có thể rebuild. | G6 | OPS |
| REQ-064 — Phát hành có kiểm soát | Build/rule/model version phải có release manifest, regression và đường rollback tương thích schema. | G6 | OPS |
| REQ-065 — Quan sát vận hành | Metric phải phân biệt phần mềm/provider/dữ liệu/hủy/stale và đo p50/p95 theo cấu hình. | G6 | OPS |
| REQ-066 — Entitlement không gây mất dữ liệu | License/module check phải chặn đúng chức năng mới, không xóa dữ liệu hoặc cắt Transaction đang chạy. | G6 | OPS |
| REQ-067 — Đo giá trị thực tế | Pilot phải đo tổng thời gian gồm review/rework trên cùng nhóm nhiệm vụ so với baseline. | G6 | PO |
| REQ-068 — Gate nghiệm thu | Release phải có traceability, critical tests đạt, defect triage và sign-off kỹ thuật/nghiệp vụ. | G1 | QA |
| REQ-069 — Hỗ trợ và sự cố | Phải có runbook, support bundle kiểm duyệt và quy trình dừng ghi/đối chiếu/khắc phục. | G6 | OPS |
| REQ-070 — Invalidation theo phụ thuộc | Nguồn/basis/calculation/family/transform đổi phải làm stale kết quả liên quan và chặn phát hành sai. | G4 | DATA |

### 6.6. Các gói bổ sung

| ID | Yêu cầu bắt buộc trong phạm vi chặng | Chặng đầy đủ | Chủ trì |
|---|---|---|---|
| REQ-071 — Hồ sơ Revit theo profile | Khi bật gói DOC-REVIT-01, view/sheet/tag/schedule phải theo manifest và được kiểm tra bằng bản in. | G5-EXT | REV |
| REQ-072 — Tạo Family theo mẫu | Khi bật gói tạo Family, chỉ sinh từ template/parameter/connector spec đã duyệt và QA trước publish. | G7-EXT | REV |
| REQ-073 — Thiết lập dự án | Phải có SetupPlan kiểm tra template/level/naming/coordinates cho model đã đăng ký; không nhân đôi khi chạy lại. | G5 | REV |

### 6.7. Bổ sung sau review v1.1

| ID | Yêu cầu bắt buộc trong phạm vi chặng | Chặng đầy đủ | Chủ trì |
|---|---|---|---|
| REQ-074 — Soạn thảo và publish kỹ năng | Phải có UI cho chuyên gia tạo/sửa Skill, ProcedureCard và draft Rule/Method; version bất biến sau submit, review theo quyền, regression trên đúng hash và publish có audit; runtime chỉ dùng bản PUBLISHED tương thích tool registry. | G2 | KB |
| REQ-075 — Gán thông tin thiết kế G4 | Phải map dữ liệu thiết kế đã duyệt tới các phần tử host có sẵn và allowlisted instance parameters qua TOOL-06/07; giữ provenance, preview/approval/receipt/Undo; thiếu target hoặc yêu cầu tạo hình học bị chặn và nêu capability cần thiết. | G4 | REV |

Các ID REQ-001–073 giữ nguyên nội dung yêu cầu; v1.1 bổ sung hợp đồng và subcase làm rõ trong các file chuyên trách. Hai hành vi bổ sung ở trên có ID mới và chưa có kết quả nghiệm thu.

## 7. Tiêu chí thành công sản phẩm

- Không phát hành nếu còn critical defect có thể ghi sai model, rò dữ liệu, làm mất dữ liệu hoặc đưa kết quả kỹ thuật sai mà không cảnh báo.
- Mọi kết quả quan trọng truy được nguồn/phương pháp/phiên bản và thao tác đã thực hiện.
- Mục tiêu pilot đề xuất: median tổng thời gian giảm ít nhất 25% trên ít nhất 20 cặp nhiệm vụ tương đương, bao gồm review/rework; không tăng lỗi critical. Đây là giả thuyết sản phẩm cần đo, không cam kết đã đạt.
- Báo median, IQR và khoảng tin cậy 95% của median theo protocol chốt trước pilot (file 11 mục 8, DEC-22). Median ≥25% nhưng cận dưới khoảng tin cậy <25% chỉ là “có xu hướng, chưa đủ bằng chứng đạt mục tiêu”; không công bố đã đạt chỉ vì đủ 20 cặp.
- Báo cáo số liệu cả nhiệm vụ thất bại/bỏ dở, không chỉ chọn các ca đẹp.

## 8. Kiểm soát thay đổi phạm vi

Feature mới có Requirement ID mới, task, test và gate. Khi người dùng phản hồi, phân biệt bug của yêu cầu hiện có với enhancement. PO quyết định ưu tiên; TL đánh giá tác động schema/adapter/security; SME duyệt tác động kỹ thuật; QA cập nhật regression. Không sửa ý nghĩa một ID đã baseline mà không tăng spec version và ghi changelog.

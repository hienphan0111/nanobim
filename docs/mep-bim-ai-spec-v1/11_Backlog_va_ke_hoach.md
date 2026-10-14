# 11 — Backlog, tiến trình và cổng nghiệm thu

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> [Mục lục](00_README.md) · [Yêu cầu](01_PRD_Pham_vi_va_yeu_cau.md) · [Kiểm thử](12_Kiem_thu_Nghiem_thu.md) · [Biểu mẫu](14_Bieu_mau_va_quyet_dinh_mo.md)

## 1. Vai trò phụ trách

PO: chủ sản phẩm/BIM Manager. TL: trưởng kỹ thuật. REV: phát triển Revit. DATA: dữ liệu/lõi nghiệp vụ. AI: agent/tìm kiếm. KB: chuẩn hóa kiến thức. CAD: parser/hình học. SME: kỹ sư chuyên môn. QA: kiểm thử. OPS: triển khai/vận hành. Một người có thể kiêm vai trò, nhưng review critical cần người độc lập hoặc ghi rõ hạn chế pilot.

## 2. Thứ tự thực hiện

```mermaid
flowchart TB
    G0["G0: Chốt nền tảng"] --> G1["G1: Core Revit"]
    G1 --> G2["G2: Kho kiến thức"]
    G2 --> G3["G3: Agent và MCP"]
    G3 --> G4["G4: Lát cắt thiết kế"]
    G3 --> G5["G5: CAD-to-BIM"]
    G4 --> G6["G6: Thương mại hóa"]
    G5 --> G6
    G5 --> G7["G7: Routing giới hạn"]
```

G4 không tạo hình học: D08 dùng PARAMETER_PATCH trên model có sẵn (T-056/AT-075), D09 chỉ xuất report draft; không phụ thuộc placement G5. G4 và G5 có thể thực hiện song song sau G3 nếu đủ người; tích hợp thực tế vẫn theo dependency từng task. T-029 thuộc G2 và phải hoàn thành trước T-022; bảng đã xếp theo dependency. Số T-xxx/D-xx là định danh ổn định, không phải thứ tự thời gian; không đánh lại số vì sẽ làm đứt tham chiếu. Vì vậy D-42 của G5-EXT có thể đứng sau D-43 của G5. T-053 thuộc G5 và phải có trước placement. Công việc vận hành G6 có thể chuẩn bị sớm nhưng gate thương mại yêu cầu đủ các lát cắt mà sản phẩm công bố hỗ trợ.

Không đưa ngày hoàn thành giả định khi chưa chốt nhân sự/dữ liệu. Tại G0, mỗi task được ước lượng ngày công theo người phụ trách; tổng tiến độ lấy theo đường găng/dependency và năng lực thực, không cộng mọi ngày công thành lịch. Các mốc dưới đây là điểm nghiệm thu, không phải lời hứa thời gian.

## 3. Cổng nghiệm thu

| Gate | Đầu vào bắt buộc | Bằng chứng đầu ra | AT bắt buộc | Người ký | Điều kiện không được thông qua |
|---|---|---|---|---|---|
| G0 | Hồ sơ mẫu, máy/Revit, phạm vi đầu tiên | D-01…D-06, D-57/58, ADR, fixture/performance manifests, decision log | Checklist G0; chưa coi PoC là PASS các AT sản phẩm | PO + TL + SME | Chưa biết Revit target, chưa có bộ dữ liệu hợp pháp hoặc tiêu chí đúng |
| G1 | G0, model test | Core build, AT G1, rollback/recovery, QTO golden, user demo | AT-001–002, AT-004, AT-006–007, AT-011–026, AT-037–038, AT-055–059, AT-068; kiểm chứng giới hạn batch và performance G1 | REV + QA + PO | Bất kỳ critical write failure; model corruption; thiếu negative tests |
| G2 | G1, nguồn đã kiểm tra quyền | KB-100, ingestion QA, citations/ACL, Skill Studio version/review/regression/publish | AT-005, AT-009, AT-027–034, AT-040, AT-061, AT-068, AT-074; budgets/results ingestion và RAG | KB + QA + SME | Nguồn critical sai, rò dữ liệu/citation không đúng hoặc thiếu vòng đời authoring/publish |
| G3 | G1+G2 | Agent scenarios, MCP compatibility, injection/budget tests | AT-035–036, AT-039, AT-062, AT-068; AT-074 runtime subcases và AT-040/061 regression | AI + QA + PO | Agent tự duyệt hoặc bỏ qua scope/policy |
| G4 | G3, method thực có SME | Space/basis/run/equipment/report + gán dữ liệu lên model có sẵn, gold calculations | AT-041–045, AT-068, AT-070, AT-075; AT-015–021 khi tích hợp D08 | SME + QA + PO | Chỉ demo giả lập, chưa xác minh method thực hoặc cần placement G5 mới hoàn thành D08 |
| G5 | G3, CAD/family đã duyệt | 200 supported +30 exception cases, placement theo 2 lô ×100, diff/QA và batch/Undo evidence | AT-008, AT-046–051, AT-053–054, AT-068, AT-073; AT-015–021 với executor PLACEMENT/SETUP; AT-070 nhánh CAD; performance G5 | CAD + REV + QA + SME | Coverage bị che; thiếu cao độ vẫn đặt; thay thiết kế không duyệt |
| G6 | Các gói sẽ bán đã qua gate | Tenant/security/restore/release/support và paired pilot | AT-003, AT-010, AT-060, AT-063–069; AT-011 và core AT-006/007/012–021 từng lane; regression các feature được bán | PO + TL + OPS + QA | Critical defect, chưa đủ quyền phân phối hoặc chưa restore thử |
| G7 | G5 ổn định | Routing support matrix và benchmark | AT-052, AT-068; AT-015–021 với executor routing; AT-053/054 regression | SME + QA + TL | Phương án vi phạm hard constraint bị coi hợp lệ |

Các AT liệt kê là nhóm bắt buộc của gate; thêm regression upstream theo thay đổi và evidence từng lane, không miễn test chỉ vì không lặp trong cột. G5-EXT bắt buộc AT-071 và critical write regression; G7-EXT bắt buộc AT-072 và file-output/approval regression khi được bật. AT-068 chạy lại ở mọi gate sản phẩm.

EXT chỉ nghiệm thu khi ScopeBaseline chọn. Nếu bỏ EXT, release notes/support matrix phải nêu rõ; không được lấy việc “không chạy test” làm bằng chứng đạt.

## 4. Danh sách công việc

Mỗi D-xx là deliverable cần tạo trong quá trình phát triển, **chưa có sẵn** trong gói spec. Các dependency dạng T-007..T-020 nghĩa toàn bộ task trong đoạn. Định nghĩa hoàn thành chung ở mục 5 áp dụng cho mọi hàng.

### G0

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-001 | Chốt phạm vi, người dùng và support matrix<br>PO + TL | Không | D-01 ScopeBaseline, decision log, Revit/build/OS profile | Các quyết định G0 có owner, bằng chứng hoặc điều kiện chặn rõ |
| T-002 | PoC Revit/Worker/Transaction/receipt<br>REV + TL | T-001 | D-02 PoC report, ADR-01/02/03/09/10 | Đọc/ghi/rollback trên bản sao; queue và recovery feasibility có bằng chứng |
| T-003 | Từ điển dữ liệu và cấu hình mẫu<br>DATA + SME | T-001 | D-03 data dictionary, parameter map, config fixture | Không trùng nghĩa/unit/GUID; PO/SME duyệt profile đầu tiên |
| T-004 | Tạo bộ model kiểm thử nền<br>QA + REV | T-001 | D-04 FIX-CORE/PARAM/UNITS/WORKSHARE/QTO manifests | Files có hash, license/permission, reset instruction và ground truth |
| T-005 | Tính đáp án chuẩn và đo baseline thủ công<br>SME + QA | T-003,T-004 | D-05 golden rule/QTO tables và thời gian baseline | Người độc lập kiểm tra count/đơn vị; ghi scope và phương pháp đo |
| T-006 | Thiết kế kế hoạch dữ liệu đánh giá<br>QA + SME | T-001 | D-06 manifests KB/CAD/CALC/AGENT và kế hoạch tách test | Nêu dữ liệu chưa có, owner tạo, số mẫu và gate cần hoàn thành |
| T-057 | Kế hoạch và ngân sách đo tác vụ nặng<br>TL + QA | T-001,T-004,T-005,T-006 | D-57 performance manifest: QTO, geometry, connectivity, CAD, placement, ingestion; workload/owner/target/gate | DEC-13 ghi rõ TBD/owner/hạn; các module đo trước gate liên quan; thiếu target hoặc evidence không được PASS |
| T-058 | Support matrix Revit và build/test lane PoC<br>REV + QA | T-001,T-002 | D-58 matrix G1/G6, adapter/runtime build config, kế hoạch installer/regression từng lane | DEC-01/19 tách target đầu tiên và danh sách hỗ trợ; T-007 chạy AT-011 G1, T-048 chạy từng lane G6; PoC không phải chứng nhận production |

### G1

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-007 | Installer và nền tảng module<br>REV | T-002,T-058 | D-07 installer, uninstall, build manifest theo matrix | AT-011 trên từng build SUPPORTED; build ngoài matrix bị chặn; clean machine có Add-in đối chứng |
| T-008 | Context, đăng ký model và UI scope<br>REV | T-003,T-007 | D-08 UI-01/02, binding registration | AT-001/006/055; đổi document không ghi nhầm |
| T-009 | API queue và snapshot reader<br>REV | T-002,T-008 | D-09 read adapter, scope/cursor snapshots | AT-002/012/013; thay epoch giữa trang bị phát hiện |
| T-010 | Parameter resolution và unit boundary<br>REV + DATA | T-003,T-009 | D-10 parameter mapper và typed values | AT-007/014; GUID/type/read-only/locale đúng |
| T-011 | Tool registry và schemas<br>TL | T-003 | D-11 catalog, machine schemas, capability handshake | AT-037/038; malformed input không có side effect |
| T-012 | Rule checks và issue lifecycle<br>DATA + REV | T-005,T-009,T-010,T-011 | D-12 5 rule kinds, findings, issue board | AT-023/024; đúng golden và coverage |
| T-013 | ChangeSet preview bất biến<br>REV | T-010,T-011,T-012 | D-13 UI-04, plan store/hash | AT-015; before/after/exclusions/metadata đầy đủ |
| T-014 | Approval và atomic executor<br>REV + TL | T-002,T-013 | D-14 approval control và Transaction executor | AT-016/017/018; negative cases không thay model |
| T-015 | Idempotency và phục hồi mất ACK<br>REV + DATA | T-014 | D-15 receipt/reconciliation runner | AT-019/006; crash boundary có kết quả an toàn |
| T-016 | Job state, Undo/Redo và Cancel<br>REV | T-014,T-015 | D-16 state tracking + UI-05 | AT-020/021; không hứa hủy sau commit |
| T-017 | QTO theo profile<br>DATA + REV | T-005,T-009,T-011 | D-17 QTO result và drill-down | AT-025; totals và occurrence membership đúng |
| T-018 | Export CSV/HTML/manifest<br>REV | T-017 | D-18 exporters và file atomic write | AT-026; Unicode/formula-injection/disk-full đúng |
| T-019 | Error contract và audit<br>TL + DATA | T-011,T-014,T-018 | D-19 errors, audit store, correlation | AT-022/038/059; truy được đủ thao tác |
| T-020 | UI hoàn thiện và offline<br>REV + QA | T-008,T-012,T-016,T-018 | D-20 UI-03/06/09/10, keyboard/scaling/offline | AT-055/056/057/058; người dùng tự hoàn thành task |
| T-021 | Nghiệm thu core và pilot nội bộ<br>QA + PO | T-004,T-005,T-007..T-020 | D-21 G1 evidence pack, defect list, pilot metrics | Critical cases đạt, sign-off; còn defect ghi rõ phạm vi release |

### G2

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-029 | Provider gateway, budget và secrets<br>AI + OPS | T-011,T-020 | D-29 provider adapter, secrets/egress policy | AT-040/061; mất provider không đổi policy, không lộ khóa |
| T-022 | Source registry, PDF/OCR và publish<br>KB + DATA | T-003,T-006,T-011,T-029 | D-22 ingestion pipeline, review UI, source versions | AT-005/009/027/030; trang lỗi và quyền dùng được ghi |
| T-023 | Video/transcript/ProcedureCard<br>KB + AI | T-022 | D-23 video pipeline và cards mẫu | AT-028; timestamp/keyframe/ngoại lệ truy được |
| T-024 | Workbook extraction và method draft<br>KB + SME | T-022 | D-24 formula inventory, inputs/outputs mapping | AT-029; external links/macros không bị bỏ qua |
| T-025 | Hybrid retrieval, ACL và citations<br>AI + DATA | T-022 | D-25 index/query/citation service | AT-031/032/033; ACL trước retrieval và nguồn đúng basis |
| T-026 | Bộ đánh giá tri thức và feedback<br>QA + SME | T-006,T-023,T-024,T-025 | D-26 FIX-KB-100, feedback queue, eval report | Đạt ngưỡng KB; AT-034; held-out không trùng nguồn tuning |
| T-055 | Skill Studio và vòng đời authoring/publish<br>KB + REV + AI | T-011,T-022,T-023,T-024,T-026 | D-55 UI-13, SkillVersion/control plane, tool dependency validation và regression log | AT-074; sửa–review–regression–publish bằng UI, không tự chạy mã/tool do AI sinh |
| T-027 | Nghiệm thu kho kiến thức và Skill Studio<br>QA + PO | T-026,T-029,T-055 | D-27 G2 sign-off, hướng dẫn nhập/review/soạn/publish | Nguồn/claim critical, AT-074 và performance G2 đạt; dataset/data-rights register có đủ |


### G3

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-028 | Agent và workflow có checkpoint<br>AI + TL | T-021,T-027,T-029 | D-28 agent orchestrator, context policy | AT-035/036/062; thiếu dữ liệu phải dừng đúng |
| T-030 | MCP facade và host compatibility<br>AI + TL | T-011,T-019,T-028 | D-30 MCP endpoint và ma trận host/protocol | AT-039; UI và MCP cùng nghiệp vụ/quyền |
| T-031 | Agent regression và UAT<br>QA + SME | T-028,T-030 | D-31 agent test pack và G3 sign-off | Injection/budget/approval/scope đạt; task completion được đo |

### G4

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-032 | Spaces, basis và dependency graph<br>DATA + SME | T-025,T-031 | D-32 space schedule, basis UI, stale propagation | AT-041/042/070; unknown không thành dữ liệu xác nhận |
| T-033 | Calculation engine và method contract<br>DATA + SME | T-032 | D-33 deterministic engine + demo method | Schema/unit/domain checks đạt; demo không được công bố là method thực |
| T-034 | Chuyển một method thực và kiểm chứng<br>SME + DATA + QA | T-024,T-033 | D-34 method version, 20 golden+10 edge, approval | AT-043; người độc lập xác minh tolerance và kết quả |
| T-035 | Catalog và lựa chọn thiết bị<br>DATA + SME | T-034 | D-35 catalog revision + ranking/explanation | AT-044; hard constraints không bị điểm mềm bù |
| T-036 | Thuyết minh và report templates<br>DATA + SME | T-032,T-034,T-035 | D-36 report draft với provenance/stale checks | AT-045/070; numeric values đúng run và chặn approved thiếu dữ liệu |
| T-056 | Gán thông tin thiết kế vào model có sẵn<br>REV + DATA + SME | T-014,T-016,T-032,T-035 | D-56 D08 mapping, PARAMETER_PATCH preview/approval/receipt/Undo và provenance | AT-075; không tạo hình học/hệ thống; thiếu target/parameter critical bị chặn |
| T-037 | Nghiệm thu lát cắt thiết kế<br>QA + PO + SME | T-032..T-036,T-056 | D-37 end-to-end case và G4 sign-off | Space/basis/method thực tới report và gán dữ liệu vào model có sẵn; AT-075; placement tắt vẫn hoàn thành scope G4 |


### G5

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-038 | CAD parser và transform<br>CAD + DATA | T-006,T-011,T-031 | D-38 parser capability/rights matrix, control-point UI | AT-046/047; hỗ trợ đúng profile, unknown không bị bỏ qua |
| T-039 | Candidate mapping và review<br>CAD + SME | T-038 | D-39 CandidateRegister, UI-11 và RFI register | AT-048; missing fields, evidence, ambiguous candidates rõ |
| T-040 | Family registry và QA<br>REV + SME | T-003,T-038 | D-40 family pack đã duyệt và QA report | AT-049; hosting/connector/GUID/version được kiểm tra |
| T-053 | SetupPlan cho dự án Revit<br>REV + SME | T-008,T-040 | D-53 template/level/naming/coordinate setup plan | AT-073; chạy lại không trùng, conflicts được giải quyết trước Apply |
| T-041 | Placement và CAD revision diff<br>REV + CAD | T-014,T-015,T-039,T-040,T-053 | D-41 placement/diff/three-way review | AT-050/051/070; không tạo trùng hoặc ghi đè sửa tay |
| T-043 | Geometry và connectivity QA<br>REV + DATA | T-038,T-040,T-041 | D-43 geometry engine/graph rules/coverage | AT-008/053/054; candidate/confirmed/unknown phân biệt |
| T-044 | Nghiệm thu CAD-to-BIM<br>QA + PO + SME | T-038..T-041,T-043,T-053 | D-44 benchmark 200+30 instances và G5 sign-off | Đạt metrics/support matrix; bước review bắt buộc không bị bỏ |

### G5-EXT

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-042 | Views/sheets/tags/schedules theo profile<br>REV + SME | T-036,T-041 | D-42 DOC-REVIT-01 hoặc quyết định chưa bật | Nếu bật: AT-071 + review bản in; nếu không: ghi rõ ngoài release |

### G6

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-045 | Shared service, identity và tenant<br>OPS + TL + DATA | T-031,T-003 | D-45 OIDC/RBAC/tenant infrastructure/config isolation | AT-003/010/060; cross-tenant negative suite đạt |
| T-046 | Security và data lifecycle review<br>OPS + TL | T-045,T-029 | D-46 threat review, secret rotation, revoke/delete paths | AT-060/061/062 ở deployment thật, không chỉ mock |
| T-047 | Backup, restore và chuyển dữ liệu<br>OPS + DATA | T-045 | D-47 backup policies + restore drill | AT-063; RPO/RTO và ACL/hash được đo trên môi trường sạch |
| T-048 | Release, observability và support theo Revit matrix<br>OPS + REV | T-045,T-046,T-047,T-058 | D-48 installer channels, per-version build/test evidence, metrics, kill switch, runbooks | AT-011/064/065/069 và core regression từng lane G6; rollback/sự cố/support bundle có evidence |
| T-049 | Entitlement và mô hình chi phí<br>OPS + PO | T-045,T-029 | D-49 module entitlements, usage report, license review | AT-066; không cắt Transaction/mất dữ liệu; cost assumptions có nguồn |
| T-050 | Pilot thương mại và quyết định phát hành<br>PO + QA + SME | T-037,T-044,T-048,T-049 | D-50 ≥20 paired tasks, median/IQR/95% CI theo protocol chốt trước, KPI report và G6 sign-off | AT-067; chất lượng không giảm; ngưỡng tiết kiệm được đánh giá minh bạch |

### G7

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-051 | Prototype tuyến MEP có giới hạn<br>CAD + REV + SME | T-043,T-044 | D-51 support matrix, candidate routing và validations | Hard constraints rõ, không thao tác ngoài scope |
| T-052 | Benchmark và quyết định mở routing<br>QA + SME | T-051 | D-52 FIX-ROUTE-A, route report, G7 go/no-go | AT-052; không valid route giả; phạm vi hỗ trợ công bố đúng |

### G7-EXT

| Task | Nhiệm vụ / chủ trì | Phụ thuộc | Kết quả bàn giao | Kiểm chứng hoàn thành |
|---|---|---|---|---|
| T-054 | Tạo Family từ template đã duyệt<br>REV + SME | T-040,T-049 | D-54 family generation workflow/QA hoặc quyết định chưa bật | AT-072; kiểm tra biên/giữa, không sửa file gốc |

## 5. Definition of Ready / Done

**Ready:** có Requirement IDs, inputs/fixtures, output contract, negative cases, owner, dependency đã đủ và cách kiểm tra. Nếu thiếu hồ sơ thật thì task tạo fixture nằm trước task nghiệm thu, không đánh completed bằng mock ngoài phạm vi.

**Done:** implementation/config/tài liệu tương ứng có version; kiểm tra tự động và thủ công cần thiết đã chạy; evidence lưu; lỗi đã triage; dữ liệu nhạy cảm không lọt log; schema/compatibility được cập nhật; reviewer xác nhận; release notes nêu giới hạn. “Viết xong” hoặc “demo chạy một lần” chưa đủ.

## 6. Các gói bàn giao nhỏ nên ưu tiên

- Slice A: chọn 10 phần tử → đọc đúng parameter/GUID/unit → hiển thị bảng → locate. Kết thúc khi AT-002/007/014/055 đạt.
- Slice B: scan lỗi → preview sửa → duyệt → apply → đọc lại → Undo. Kết thúc khi AT-015…AT-020 đạt kể cả ca lỗi.
- Slice C: QTO → drill-down → export → so bảng chuẩn. Kết thúc khi AT-025/026 đạt.
- Slice D: hỏi tài liệu → mở đúng nguồn → thiếu bằng chứng thì dừng. Kết thúc khi AT-031…AT-033 đạt.
- Slice E: một yêu cầu ngôn ngữ tự nhiên gọi lại Slice B, giữ đầy đủ approval và audit. Kết thúc khi AT-035/036/039/062 đạt.

## 7. Cách quản lý tiến trình hằng tuần

Trạng thái task: NOT_STARTED, READY, IN_PROGRESS, BLOCKED, IN_REVIEW, ACCEPTED. Báo cáo tuần gồm task hoàn thành có evidence, task đang chạy, blocker, quyết định cần người phụ trách, rủi ro ảnh hưởng gate. Không dùng tỷ lệ % cảm tính của task dài; chia checkpoint có output cụ thể.

Mỗi lần demo dùng build và fixture được ghi lại. Backlog phản hồi ghi loại bug/enhancement, tần suất, thời gian ảnh hưởng, severity và cost estimate. PO ưu tiên theo giá trị/độ rủi ro, không thêm feature vào bản đang nghiệm thu nếu chưa đánh giá lại.

## 8. Pilot và KPI

Ít nhất 20 cặp nhiệm vụ tương đương giữa cách hiện tại và sản phẩm, phân bố người dùng và loại việc trong scope. Tránh đo cùng một người làm ngay lại đúng dữ liệu đã nhớ mà không ghi learning effect; có thể đổi thứ tự hoặc dùng bộ tương đương.

Thời gian tổng = chuẩn bị + thao tác + chờ + review + sửa lại. Tiết kiệm mỗi cặp = (baseline − assisted)/baseline. Báo median, IQR, số thất bại và lỗi critical; đính kèm dữ liệu thô. Mục tiêu median ≥25% là đề xuất, không là điều kiện kỹ thuật duy nhất. DEC-22 khóa protocol trước thu dữ liệu: cách ghép cặp, learning effect, xử lý fail/bỏ dở, phương pháp khoảng tin cậy 95%, đơn vị lấy mẫu (giữ nhóm theo người dùng khi một người làm nhiều task), số lần resample/seed nếu dùng bootstrap. Báo IQR và 95% CI cùng số cặp/người; không coi 20 cặp tự động đủ bằng chứng.

Chỉ ghi “đạt mục tiêu tiết kiệm” khi median và cận dưới 95% CI đều ≥25%, không tăng critical errors. Nếu median ≥25% nhưng CI còn bao gồm mức <25%, kết luận “có xu hướng, chưa đủ bằng chứng đạt mục tiêu”; nếu CI bao gồm 0, nêu rõ chưa xác nhận được cải thiện. Protocol không tính được CI đáng tin cậy thì giữ kết luận chưa đủ bằng chứng, không mặc định PASS. Không đổi phương pháp sau khi thấy kết quả để vượt ngưỡng. Nếu không đạt, giữ bản pilot, phân tích bottleneck rồi điều chỉnh phạm vi thay vì sửa cách đo để đạt.

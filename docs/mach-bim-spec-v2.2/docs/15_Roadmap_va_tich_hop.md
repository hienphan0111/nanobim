> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 15 — Roadmap và các gate tích hợp

![Roadmap theo dependency](../diagrams/08-roadmap.svg)

Các phase là thứ tự dependency và phạm vi nghiệm thu, không phải mốc ngày đã cam kết. Có thể release cộng tác ở P2/P3 trước AI/CAD; khi chọn scope nhỏ hơn phải lập ReleaseScope ghi excluded capabilities. Gate hardening P7 áp dụng lại cho mọi release production, không đợi làm xong CAD mới bảo mật/backup. E1 không nằm cam kết mặc định. Web W1 được hoãn; desktop P0–P7 không phụ thuộc W1.

| Phase | Vertical slice phải demo | Entry → exit gate | Owner nghiệm thu |
|---|---|---|---|
| P0 | UI baseline→support matrix→fixture thật | Chốt DEC blocking; PoC trên lane tham chiếu 2025 và xác nhận lane thật trước P1 (DEC2-01); capability registry, device enrollment và approval token đã chốt mức spec (DEC2-19/20); PoC Electron PDF/worksheet/IPC, identity, ExternalEvent, receipt strategy; traceability | PO + TL + REV + QA |
| P1 | Electron→agent→đúng RVT→snapshot→stale; FastAPI foundation ở dev | Domain build độc lập; installer máy sạch; no wrong-doc API; mock và live evidence riêng | TL + REV + QA |
| P2 | Hai Electron desktop: A tạo project/docs/issue→B nhận/sửa→A verify | Shared auth/ACL; immutable files; outbox; ETag race; manual screenshot; backup basic | PO + BE + QA |
| P3 | Snapshot→rule→finding→capture→issue→focus→close; manual PDF/HTML tĩnh review; QTO export | Real Revit target evidence; partial coverage; lost connection; đúng page/revision; AI off vẫn dùng | REV + SME + QA |
| P4 | Source→review/index→citation→Skill Studio→published pinned run | Rights/ACL/injection suite; citations; budgets; skill exact-hash regression; no write capability | KB/AI + SME + QA |
| P5 | Một method approved→report→mapped parameter preview→approve→apply→verify→Undo | 20 golden+10 edge; units/basis; crash/lost-ACK/replay; limits; receipt PoC đạt | SME + REV + QA |
| P6 | CAD transform→QA family→candidates→multi-batch placement→diff | Parser/legal support; control points; family lane; partial recovery; geometry/QTO performance | CAD/REV + SME + QA |
| P7 | Clean install→restore→pilot→support drill | Critical tests100%; no open blocker/critical; security review; release manifest/rollback; pilot evidence | PO + TL + OPS + QA |
| W1 | Next.js workspace→shared API→paired device relay | Deferred sau desktop release gate P7; own browser/ACL/device tests; không phụ thuộc E1 | PO + FE + BE + QA |
| E1 | Chọn riêng docs/routing/family generation | Spec/profile/fixture/golden/performance/print or geometry QA riêng; disabled nếu chưa đạt | PO + SME + REV |

## Tổ chức tích hợp liên tục

Bắt đầu mỗi slice bằng use-case contract, deterministic fake và fixture. FE nối fake có cùng schema; BE/REV implement ports; contract suite chạy cả fake và adapter thật. Sau đó integration env có hai accounts, blob store, job runner và Revit workstation. Merge nhỏ theo feature flag, default off khi thiếu dependency. Không để FE tự đoán API rồi sửa đồng loạt cuối sprint.

Pipeline: static/lint/build → domain unit/contract tests → DB/blob integration → UI flow → Windows/Revit lane → release evidence. Live lane có fixtures reset và serialized model mutations; không dùng model dự án đang làm. Provider eval riêng có budget và version pin. Mọi thất bại có reproduction seed/fixture hash, expected/actual và context IDs.

## Mẫu lịch để lập kế hoạch nhân sự

Đề xuất sprint2 tuần; mỗi sprint cam kết 1–3 vertical slices nhỏ đủ QA, không cam kết hoàn tất một phase theo số thứ tự. P0 timebox khảo sát 1–2 sprint; các phase còn lại tính từ WBS sau spike, staffing và throughput thực. ROM trong CSV là **ngày công**, chưa gồm procurement, SME waiting, legal/source access, Revit lane mở rộng hoặc vận hành dài hạn. Không chia tổng ngày công cho số người để suy lịch vì dependencies/skill bottlenecks.

Khi cần rút scope, giữ trọn journey P2 hoặc P3 và đánh unavailable modules khác. Không cắt receipt/ACL/negative tests khỏi một capability đã bật. P4/P5 có thể chuẩn bị fixtures độc lập trong khi P3 chạy, nhưng production gate vẫn tuân dependencies.

## Gate P0 contract readiness v2.1

P0 gồm các task API theo nhóm: identity/projects, assets/uploads, models/local bridge, issues/events, review/QTO/family và bundle validation. Tất cả P1–P3 operation schemas phải tồn tại, validate và có negative fixtures trước sign-off P0. W2-REVIEW-04-C/I/V ở P5, W2-REVIEW-04-C phụ thuộc W2-DESIGN-04-V. Gate P3 không còn phụ thuộc report động. P0 technical spikes identity/receipt/upgrade là kiểm chứng phương án, không đóng task implementation P1/P5 thay cho chúng.

## Gate Electron/backend và web deferred
P0 giữ các identity/receipt/upgrade PoC v2.1, thêm Electron viewer/table/IPC trên máy Windows mục tiêu. Không bỏ receipt PoC vì chọn shell mới. P1 bổ sung main/preload isolation, auth adapter, local-agent lifecycle, Python API foundation và portable UI packages. P2 chạy cộng tác qua desktop; P3 viewer/rules/QTO; P5 canonical Python calculation; P7 coordinated signed release.

W1 là lane sau desktop release, không cộng effort W1 vào MVP P2/P3. phase-summary.csv tách deliveryScope; E1 vẫn optional độc lập. W1 được khởi động khi desktop ReleaseScope đã đạt P7 checklist, không yêu cầu mọi optional module hoàn tất.

## ReleaseScope cho bản giao sớm

WBS mặc định biểu diễn toàn bộ scope P0–P7. Nếu phát hành pilot chỉ gồm P2/P3, lập ReleaseScope và áp dụng các kiểm tra P7 tương ứng (ký package, tương thích agent/add-in, cài/cập nhật/gỡ, recovery, vận hành) cho scope đó; feature chưa đạt bị tắt. Đây không phải đánh dấu toàn bộ gate P7 hoặc các phase P4–P6 là hoàn thành. Gate W1 chỉ xét sau scope desktop đã được nghiệm thu.

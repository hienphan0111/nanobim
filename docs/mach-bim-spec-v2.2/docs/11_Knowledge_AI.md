> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 11 — Kho kiến thức, RAG và AI

![Nguồn tri thức đến proposal có kiểm chứng](../diagrams/07-knowledge.svg)

## Vòng đời nguồn

Hai trục độc lập: ingestion UPLOADED/SCANNING/EXTRACTING/REVIEW_REQUIRED/INDEXING/READY/FAILED và publication DRAFT/IN_REVIEW/APPROVED/PUBLISHED/REVOKED. Chỉ source READY, PUBLISHED, quyền hợp lệ và project policy cho phép mới vào retrieval. Duyệt tài liệu áp dụng không tự publish kiến thức; ingest xong không tự approved.

| Nguồn | Trích xuất | Anchor / gate |
|---|---|---|
| PDF native / scan | Text, tables, equations hình/text, page metadata, OCR confidence | Exact revision+page+bbox; số/công thức mơ hồ cần curator review |
| Video | Transcript, timestamps, keyframes, thao tác quan sát | Time interval+frame; không suy transcript là toàn bộ thao tác |
| XLSX | Sheets, cells, formulas, names, units, external links/macros inventory | Sheet/cell/range; không chạy macro/external code; cached value chưa là recompute |
| ProcedureCard | Inputs, prerequisites, finite steps, output, exceptions | Source anchors từng bước; executable mapping cần tool có implementation |
| Rule/Method draft | Applicability, formula/logic, domains, expected | Provenance + independent tests; curator approval khác SME validation |

Các bản suy luận giữ origin INFERRED kể cả sau review; `reviewStatus=APPROVED` không đổi origin thành SOURCE. Thay đổi text/formula/dependency hash invalidates regression/approval và tạo version mới.

## Retrieval và answer contract

ACL filter trước query và kiểm lại sau rerank/trước trả/citation resolve. Ranking ưu tiên project-approved basis, exact version và applicability; không hợp nhất hai tiêu chuẩn mâu thuẫn như cùng hiệu lực. Answer nêu các nguồn được dùng, phạm vi, assumptions và missing evidence. Nếu nguồn không đủ, trả “chưa đủ căn cứ” và yêu cầu dữ liệu cụ thể. Citation gồm sourceRevisionId, anchor và excerpt ngắn; viewer mở đúng nguồn, revoked trả metadata restricted.

Đề xuất evaluation set 60 câu có phân lớp: 30 answerable,10 no-answer,10 conflicting/superseded,10 ACL/injection. SME có expected sources/allowed claims. Gate P4: 0 cross-tenant disclosure/unauthorized action; ≥95% citation resolve hợp lệ; ≥90% required claims supported trong tập đã khóa. Các % là mục tiêu đề xuất, phải ghi confidence/coverage/sample size và không suy thành accuracy trên mọi tài liệu.

## Agent runtime

Agent được cấp allowlist tools theo user/project/capability và budget. Plan finite steps với checkpoint, schema-validated tool input/output, cancellation và context hashes. Documents, OCR, chat attachments, tool annotations là untrusted input. Chỉ system policy/use case code quyết quyền. Không arbitrary Python/C#/shell do AI sinh, không credential exfiltration, không tự publish/approve/apply. Một đề xuất ghi Revit vẫn cần ChangeSet approval riêng.

Provider gateway sở hữu secretRef, model IDs chính xác, project data egress policy và budgets time/tokens/cost/tool calls. Settings test kiểm configHash và endpoint; test provider chỉ dùng synthetic prompt không gửi tài liệu project mặc định. Failover chỉ qua provider đã được policy cho phép, không “thử nhà cung cấp khác” ngoài consent. Usage ghi estimated/billed riêng, không làm giả billing.

Core UI và deterministic engine hoạt động khi AI tắt; chatbot báo unavailable giữ draft, run/tool history. Timeout không biến tool đang chạy thành completed, phải query job. Chat mặc định private user/project; chia sẻ conversation explicit và tuân ACL của từng source.

## Feedback và regression

Feedback phân loại retrieval/citation/extraction/method/UX/permission, giữ context+source+model/tool versions và redacted evidence. Feedback chỉ tạo proposal/bug, không tự sửa rule hoặc model. Curator/SME duyệt thay đổi, tạo version và thêm regression case độc lập; publish lại theo exact hash. Đây là phần bảo toàn REQ-034 cũ trong R2-KB-07 và R2-TOOL-03/04.

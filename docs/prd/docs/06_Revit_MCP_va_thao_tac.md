> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 06 — Kết nối Revit/MCP, focus và transaction

![Luồng chụp và mở vị trí issue](../diagrams/03-capture-focus.svg)

## State model thay cho một đèn connected

| Lớp | States / dữ liệu | Điều kiện mở action |
|---|---|---|
| ConnectionProfile | UNCONFIGURED, CONNECTING, READY, AUTH_REQUIRED, ERROR, UNSUPPORTED | Config hash đã test, protocol/capabilities tương thích |
| Worker / device | ONLINE, OFFLINE, EXPIRED; deviceId, lastSeen, owner | Session pair thuộc user; TTL và policy hợp lệ |
| Revit session | NO_REVIT, BUSY, READY; process/sessionId, version/build | API queue còn hoạt động và lane được hỗ trợ |
| Model binding | UNBOUND, CLOSED, MATCHED, MISMATCH, AMBIGUOUS, STALE | MATCHED, saved identity hoặc session-only đã rõ |
| Snapshot | QUEUED, READING, COMPLETE, PARTIAL, STALE, FAILED | Required coverage đầy đủ, epoch start=end |

Trang Dự án vào lần đầu tải registry rồi kiểm tra connection; khi đổi project/session/config dùng generation token để loại response cũ. Đề xuất refresh health 15 giây khi foreground, stale sau 45 giây không ACK; đây là cấu hình cần đo, không đoán connected từ timer. Event document-open/close/activate/change làm invalidate ngay. Không background spam modal lỗi.

## Bridge contract

Tên `mach_revit_context`, `mach_revit_capture_view`, `mach_revit_focus_issue` là **tool tùy biến của ứng dụng**, không là tên chuẩn MCP. Profile compatibility chấp nhận bridge v1 của UI prototype; v2 chính là wire contract `contractVersion: 2.1` (bảng version chương05), thêm envelope `contractVersion`, binding/session/epoch, capability và applied ACK. Adapter v1→v2 chỉ map field chứng minh được; thiếu epoch/identity/receipt thì capability liên quan UNAVAILABLE. Không gán giá trị giả để đủ schema.

Handshake: initialize negotiated protocol → initialized notification → tools/list + schema fingerprint → context tool → verify lane/device/document → READY. MCP transport có JSON-RPC, Streamable HTTP JSON/SSE, session/version headers theo profile pin [S03]. Tool annotations là metadata, không tự cấp trust hoặc quyền [S05]. Auth của HTTP MCP cần đúng audience/resource và không passthrough token của upstream [S04]. Desktop private IPC vẫn có ACL theo Windows user và nonce handshake, khác auth web. Streamable HTTP MCP façade chỉ dành cho development và tương thích prototype/MCP client ngoài; production desktop đi named pipe main→agent (chương22), HTTP MCP default off và chỉ bật bằng feature flag dev.

Khi bật dev profile, worker chỉ bind loopback cho local HTTP, origin allowlist rõ, payload/time/rate limits. Named pipe nối worker/add-in có frame length, messageId, deadline, cancellationId và authenticated user/session. Không truyền live Revit objects qua boundary.

## Snapshot / identity

Snapshot request có explicit scope: SELECTED_ELEMENTS, ACTIVE_VIEW hoặc EXPLICIT_IDS; ALL_MODEL yêu cầu lựa chọn rõ và quota. Canonical scope gồm host+linked occurrences, categories, fields và exclusions; tạo SHA-256. ElementId chỉ hữu ích trong session; persisted refs ưu tiên UniqueId + stable document key + link instance path. Closed/unsaved/multi-open/Save As/copy phải có fixtures riêng. Mỗi page phải cùng snapshot/epoch, cursor scoped actor; epoch đổi dừng và yêu cầu snapshot lại.

Mọi Revit API chạy trong context hợp lệ qua ExternalEvent; network thread enqueue DTO, không gọi Document trực tiếp. ExternalEvent handler thực hiện khi Revit cho phép [S02]. Snapshot chia chunk theo time budget đo tại P1; BUSY có progress, không để UI đứng lâu rồi giả completed.

## Capture và focus

1. Reviewer chọn model/view/sheet. Adapter xác minh active document, target và epoch; capture ảnh và metadata trong cùng observation window. Nếu context đổi, bỏ cả kết quả.
2. Upload ảnh READY; lưu Viewpoint immutable và issue source refs. Target có viewUniqueId, sheetUniqueId?/viewportUniqueId?, camera hoặc bbox, element occurrence refs, document version.
3. Assignee mở issue, chọn thiết bị/session đang có model đúng. File đóng → hướng dẫn mở trong Revit; không tự mở path do issue cung cấp.
4. Khác revision → resolve refs, hiển thị thay đổi/missing và xin quyết định focus gần nhất chỉ khi có mapping hợp lệ. Cancel không gửi action. Source snapshot/ảnh gốc không thay.
5. Adapter mở target, đặt vùng nhìn/selection theo capability và kiểm lại actual view/document. UI báo thành công sau applied ACK; request accepted không đủ.

PDF pin dùng normalized tọa độ top-left của unrotated crop box, pageIndex 1-based; viewer áp inverse transform khi rotation/zoom. Muốn mở Revit phải có DocumentToSheetMapping đúng revision, sheet/viewport và calibration. Screenshot upload tay không có mapping tự động. Camera unsupported hoặc deleted element vẫn có ảnh để đọc, không nhảy sang file khác.

## Ghi model — chỉ mở ở P5/P6

![Vòng đời ChangeSet](../diagrams/04-safe-write.svg)

Lệnh preview đọc hiện trạng và xuất diff trước/sau, target/mapping/source hashes, policy, exclusions, counts. Approver duyệt exact planHash/scopeHash/session/epoch với expiry đề xuất 15 phút; mọi thay đổi critical dependency làm approval invalid. Executor kiểm capability, membership, active doc, current values, editability/worksharing và hash lại ngay trước transaction. Không giữ transaction khi chờ mạng, LLM hoặc người dùng.

Một batch = một Transaction + receipt trong cùng model commit; fixture PoC xác nhận receipt được rollback/Undo cùng dữ liệu. Pending failure processing không là success. Sau commit verify postconditions và trả receipt; Saved/Unsaved/CentralSynced là trạng thái riêng, không tự Save/Sync/Relinquish.

| Tình huống lỗi | Hành vi |
|---|---|
| Validation thất bại trước transaction | REJECTED, không side effect |
| Exception trong transaction | Rollback toàn batch; kiểm trạng thái thực rồi FAILED_ROLLED_BACK |
| Mất ACK sau commit | UNKNOWN → query receipt và postconditions; không replay |
| Intent có, receipt không có | UNKNOWN; đối chiếu journal/receipt/event/retention; không auto retry vì before state giống có thể do Undo. Manual review nếu không chứng minh được outcome |
| Receipt có, postcondition mismatch | RECONCILIATION_REQUIRED; có thể user đã sửa/Undo; không tự ghi lại |
| Undo | REVERTED_BY_USER khi xác minh; downstream stale, lịch sử không xóa |
| Cancel | Trước transaction hoặc checkpoint giữa lô; không abort thread khi commit |
| Batch sau lỗi | Workflow PARTIAL, liệt kê batch committed/failed/not-started; không tuyên bố all-or-nothing |

Limits baseline: parameter patch ≤500 elements và ≤2.000 cells; placement ≤200 candidates, ≤500 elements, ≤2.000 cells mỗi batch. Một candidate tạo nhiều elements/cells phải đếm thực từ plan. 200 candidates ×15 cells =3.000, cần hai lô100; mỗi lô lấy snapshot và approval mới. Không ngầm chia sau user đã duyệt một scope khác.

## Receipt ExtensibleStorage và journal — đặc tả v2.1

Schema name `MachBimOperationReceiptV1`; Schema GUID cố định `6b9c4ef0-7a31-4a6e-9df5-2c70b381d946` do ứng dụng đề xuất. Payload JSON projection ở `contracts/schemas/operation-receipt-v1.json`; field mapping sang Revit types theo bảng dưới.

Mỗi operation tạo một `Autodesk.Revit.DB.ExtensibleStorage.DataStorage` đặt tên hiển thị `MACH_BIM_RECEIPT_<operationId>`; identity đọc bằng schema GUID+OperationId, không dựa tên. DataStorage.Create và SetEntity nằm **trong cùng Transaction** với thay đổi model. Không tạo receipt trong transaction thứ hai. Dùng Schema.Lookup, chỉ SchemaBuilder.Finish nếu chưa có; schema đã tồn tại phải đúng field fingerprint. `ReadAccessLevel=Application`, `WriteAccessLevel=Application`, ApplicationGUID lấy đúng AddInId cố định từ release manifest; không chứa credential/tên người trong entity. ExtensibleStorage không thay thế server authorization. [S06–S08]

| Field trong MachBimOperationReceiptV1 | Revit field type | Ý nghĩa |
|---|---|---|
| SchemaVersion | int | 1 |
| OperationId, ChangeSetId, ActorId | Guid | ID nghiệp vụ; ActorId opaque, quyền kiểm ngoài storage |
| BindingId, SessionId | Guid | Context lúc execute; session được server/worker map tới process |
| DocumentKeyHash, PlanHash, ScopeHash, PolicyHash | string | SHA-256 lowercase hex64 |
| BeforeDigest, AfterDigest, JournalRecordHash | string | Canonical before/after payload digest và durable INTENT digest |
| EpochBefore | string | Decimal counter, tránh int32 overflow; chỉ so trong session |
| PreparedAtUtc | string | ISO8601 lúc chuẩn bị commit; không giả vờ là thời gian commit đã biết |
| AdapterBuildHash | string | Build đã xác minh handshake |

Entity không lưu full parameter diffs/ảnh/tài liệu; SQLite journal giữ canonical payload và shared evidence giữ bản sync có ACL. Receipt xuất hiện trong committed model là dấu hiệu cần verify, không tự đủ để công bố SUCCEEDED nếu postconditions chưa đạt. Schema registration trong process có thể còn sau rollback; **entity/DataStorage**, không chỉ Schema.Lookup, mới là bằng chứng operation.

Giới hạn chính sách ban đầu: ≤1.000 receipt DataStorage/model, ≤2KiB canonical serialized payload/receipt và ≤2MiB tổng payload (không phải giới hạn overhead nội bộ Revit). Khi chạm một giới hạn trả RECEIPT_RETENTION_REQUIRED trước transaction. Không tự prune trong apply. Maintenance command riêng có preview/approval chỉ prune receipts settled ≥90 ngày, đã archive journal+evidence có checksum và không còn unresolved dependency; unresolved/unknown luôn giữ. Nếu không có bản backup xác minh, chặn prune. Archive/tombstone operationId+planHash giữ suốt retention dự án để không replay sau prune. Budget có thể đổi qua approved policy/benchmark, không do AI tăng.

Journal SQLite bật durable commit theo profile đã test, lưu INTENT trước enqueue API: operationId unique, context, canonical plan/digests, approvalRef, state, receiptElementUniqueId?, lastObservation, archive/tombstone. Sau commit adapter trả receipt+postconditions, worker append outcome. Nếu crash giữa hai bước, journal có thể lùi so với model: quy trình reconcile bắt buộc.

| SQLite / RVT quan sát | Quyết định reconcile |
|---|---|
| INTENT + matching receipt + after state | Verify same binding/lineage, hashes, actual values; mark COMMITTED_VERIFIED, không apply lại |
| INTENT + receipt thiếu | UNKNOWN; before state giống không tự chứng minh chưa từng commit/Undo/prune. Kiểm event/retention/lineage; manual review nếu chưa đủ bằng chứng |
| Receipt có, journal thiếu | RECOVERED_RECEIPT record read-only; tải evidence có quyền và verify; chưa có diffs/context thì RECONCILIATION_REQUIRED |
| Hash khác hoặc state không khớp after | RECONCILIATION_REQUIRED; không sửa receipt hoặc model cho khớp journal |
| Có event Undo được đối chiếu + receipt biến mất + before restored | REVERTED_BY_USER, stale downstream, tombstone retained; không replay |
| Pruned/archived receipt | Lookup archive/tombstone; thiếu dữ liệu → UNKNOWN, không “receipt absent = retry safe” |

Không replay tự động operation đã execute mà outcome chưa rõ. Retry read/reconcile giữ operationId; plan mới sau manual decision cần snapshot/approval mới. Model chưa Save có thể mất cả changes/receipt khi process crash; journal không được biến commit cũ thành persisted state. Restore database không rollback RVT.

## Worksharing preflight cho toàn lô

Trong valid API context, trước Transaction, đọc từng **existing target và existing dependency sẽ bị sửa**: host/type/level liên quan theo effect plan, cùng receipt storage nếu có update bảo trì. Dùng CheckoutStatus và GetWorksharingTooltipInfo để lấy owner; GetModelUpdatesStatus cho update status. [S09–S10]

- `OwnedByOtherUser` → REJECTED / WORKSHARING_OWNED_BY_OTHER; report tất cả blocker `{uniqueId, owner, checkoutStatus}`. Owner unavailable ghi null/unknown, không đoán.
- `UpdatedInCentral` hoặc `DeletedInCentral` → REJECTED / RELOAD_LATEST_REQUIRED hoặc TARGET_DELETED_IN_CENTRAL. Người dùng xử lý Reload Latest thủ công rồi snapshot/preview/approval lại.
- `CurrentWithCentral` mới qua bước kiểm trạng thái; `NotYetInCentral` có thể hợp lệ cho element local mới nếu identity/effect plan chứng minh đúng. Unavailable/không xác minh được state → WORKSHARING_STATUS_UNAVAILABLE, fail-closed.
- Bất kỳ blocker nào từ chối **cả batch**, trả danh sách, không skip subset; không tự gọi CheckoutElements/CheckoutWorksets hàng loạt, ReloadLatest/Sync/Relinquish.
- Cached status không đảm bảo quyền edit tức thời [S09]. Race sau preflight vẫn có thể gây failure; Transaction phải rollback cả mutations và receipt. Không chuyển implicit borrowing của Revit thành bảo đảm lock đã được app nắm.

Placement batch có new elements chưa có UniqueId thì preflight các existing dependencies và quyền tạo; sau create xác minh type/host/count/postconditions trong cùng Transaction. Batch sau lỗi không rollback batch trước; report PARTIAL rõ.

## Handshake và version skew

Handshake DTO có workerBuildHash, expectedAdapterBuildHash từ signed manifest, actual adapterBuildHash, adapterContractVersion, Revit major/build, processId, sessionId, nonce và capabilities. Nếu hashes lệch: state/error RESTART_REVIT_REQUIRED; context basic chỉ dùng hiển thị diagnosis, mọi snapshot/capture/focus/write blocked. Không fallback adapter schema cũ chỉ vì JSON parse được. Sau user lưu và đóng Revit, updater kiểm process lần nữa, swap versioned install directory atomically; start Revit mới và handshake lại. Không terminate process hoặc ghi đè DLL locked.

## Electron và runtime boundary v2.2
Electron main nối local agent bằng named pipe theo user; agent nối add-in bằng pipe riêng. Không load RevitAPI.dll trong Electron/Node/Python hoặc agent để thao tác model. Agent .NET10 đề xuất độc lập runtime; add-in build theo exact Revit lane, ví dụ2025/2026 .NET8. Agent singleton per Windows user, mọi Revit session có PID/session/epoch riêng; chọn nhầm session trả lỗi trước ExternalEvent. Đóng renderer/main không đồng nghĩa cancel Revit command đã accepted; reconcile bằng operationId trước retry.

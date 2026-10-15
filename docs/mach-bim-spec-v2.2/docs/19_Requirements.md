# 19 — Danh mục 110 yêu cầu v2.2

99 requirements cũ giữ ID; 11 requirements mới Electron/Python/Web. Status sản phẩm chưa triển khai. W1 deferred.

## R2-CORE-01 — Khóa phạm vi và compatibility

**Gate P0 · Owner TL · DESKTOP_BACKEND_REVIT**. Chốt major/build Revit, OS, deployment, dữ liệu và quyền sử dụng trước build sản phẩm.

- Đạt khi: Support matrix có owner, build chính xác và bằng chứng PoC.
- Ca lỗi bắt buộc: Build ngoài matrix bị UNSUPPORTED_VERSION, không nạp adapter.
- Contract target: CompatibilityManifest · Fixture: F-OPS-LANE.

## R2-CORE-02 — Fixtures và ground truth

**Gate P0 · Owner QA · DESKTOP_BACKEND_REVIT**. Tách fixtures tổng hợp, fixture Revit thật và bộ held-out; mỗi bộ có hash, quyền dùng, cách reset.

- Đạt khi: Manifest truy được expected outputs và người kiểm chứng độc lập.
- Ca lỗi bắt buộc: Không dùng mock làm bằng chứng nghiệm thu Revit thật.
- Contract target: FixtureManifest · Fixture: F-SYN-ORACLE.

## R2-CORE-03 — Shell và routing

**Gate P1 · Owner FE · DESKTOP_BACKEND_REVIT**. Electron React/TypeScript giữ 15 trang gốc, 4 submenu thiết kế, tab hai panel, deep link, lịch sử điều hướng và dirty guard; app assets đóng gói offline.

- Đạt khi: Click menu, Back, reload và chuyển tab giữ đúng phạm vi.
- Ca lỗi bắt buộc: Click input hoặc nền trang không điều hướng do body[data-route].
- Contract target: RouteState · Fixture: F-SYN-ROUTES.

## R2-CORE-04 — Bàn phím và responsive

**Gate P1 · Owner FE · DESKTOP_BACKEND_REVIT**. Dùng semantic controls, keyboard tabs, focus recovery; hỗ trợ desktop, 200% scaling và panel xếp dọc.

- Đạt khi: Hoàn thành chọn hồ sơ, lọc và mở issue chỉ bằng bàn phím.
- Ca lỗi bắt buộc: Không mất nội dung đang gõ khi refresh kết nối bất đồng bộ.
- Contract target: WorkspaceAccessibilityState · Fixture: F-SYN-A11Y.

## R2-CORE-05 — Contracts và DTO độc lập

**Gate P1 · Owner BE · DESKTOP_BACKEND_REVIT**. Python domain không tham chiếu RevitAPI, UI, SDK AI hoặc database; OpenAPI/JSON Schema có version và generated TS/Python/C# clients.

- Đạt khi: Build Domain và contract tests không cần cài Revit.
- Ca lỗi bắt buộc: Unknown major, field/type sai bị từ chối trước side effect.
- Contract target: ContractVersionEnvelope · Fixture: F-SYN-CONTRACT.

## R2-CORE-06 — Kho local và migrations

**Gate P1 · Owner DATA · DESKTOP_BACKEND_REVIT**. SQLite chỉ lưu dữ liệu thiết bị/cache/job; migration có backup, version và recovery.

- Đạt khi: Nâng schema trên bản sao giữ IDs, hashes và dữ liệu.
- Ca lỗi bắt buộc: Không dùng SQLite trên network share làm DB cộng tác.
- Contract target: LocalStoreMigrationPlan · Fixture: F-OPS-SQLITE.

## R2-CORE-07 — Nguồn dữ liệu và trạng thái thật

**Gate P1 · Owner FE · DESKTOP_BACKEND_REVIT**. Phân biệt DEMO, LIVE, CACHED, STALE, ERROR; action thành công chỉ sau ACK có kiểm chứng.

- Đạt khi: Chưa endpoint hiển thị chưa cấu hình; không tạo request mạng.
- Ca lỗi bắt buộc: Mất phản hồi không được hiển thị connected/completed từ dữ liệu cache.
- Contract target: DataOriginState · Fixture: F-SYN-CONNECTION.

## R2-CORE-08 — Installer và worker lifecycle

**Gate P1 · Owner REV · DESKTOP_BACKEND_REVIT**. Cài đúng lane Revit; worker riêng và health check; gỡ ứng dụng bảo toàn add-in khác. Bộ cập nhật kiểm Revit.exe trước thay DLL; nếu còn mở thì chặn RESTART_REVIT_REQUIRED, yêu cầu người dùng lưu/đóng thủ công, không kill process.

- Đạt khi: Update khi Revit mở không thay byte DLL hoặc worker đang dùng; đóng Revit rồi cài atomically, giữ rollback manifest.
- Ca lỗi bắt buộc: Không overwrite DLL bị khóa, không ép thoát Revit để cập nhật.
- Contract target: InstallerManifest · Fixture: F-OPS-UPGRADE.

## R2-PROJECT-01 — Identity và membership

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. OIDC/session thật; quyền theo capability canonical chương02 và tenant/project, kiểm tra ở API, worker và adapter khi cần.

- Đạt khi: Hai tài khoản thật thấy đúng dự án được cấp.
- Ca lỗi bắt buộc: Đổi projectId trong URL hoặc body không đọc được dự án khác.
- Contract target: PrincipalMembership · Fixture: F-SYN-ACL.

## R2-PROJECT-02 — Quản lý dự án

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. CRUD metadata, owner/members, mode DESIGN hoặc MODEL_FROM_DESIGN, giai đoạn và ngày hợp lệ.

- Đạt khi: Tạo dự án rỗng; mã duy nhất trong tổ chức; owner là thành viên.
- Ca lỗi bắt buộc: Không xóa owner cuối hoặc thành viên đang giữ issue mà chưa bàn giao.
- Contract target: ProjectCreateUpdate · Fixture: F-SYN-PROJECT.

## R2-PROJECT-03 — Danh mục dự án linh hoạt

**Gate P2 · Owner FE · DESKTOP_BACKEND_REVIT**. Thẻ/bảng, tìm, lọc giai đoạn/trạng thái, ghim cá nhân, chỉ dự án tham gia, export có ACL.

- Đạt khi: Bộ lọc kết hợp và deep link mở đúng workspace.
- Ca lỗi bắt buộc: Ghim cá nhân không đổi cấu hình hay visibility của nhóm.
- Contract target: ProjectListQuery · Fixture: F-SYN-PROJECT-LIST.

## R2-PROJECT-04 — Nhân bản và lưu trữ dự án

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. Nhân bản cấu hình có lựa chọn; archive là soft state, restore có kiểm quyền.

- Đạt khi: Bản sao không mang issue/chat/model binding của nguồn.
- Ca lỗi bắt buộc: Project archived không nhận ghi mới hoặc job mới.
- Contract target: ProjectCloneArchiveCommand · Fixture: F-SYN-CLONE.

## R2-PROJECT-05 — Cấu hình và basis có phiên bản

**Gate P2 · Owner DATA · DESKTOP_BACKEND_REVIT**. Tenant defaults → project overrides → user/device prefs; hiển thị effective values và nguồn.

- Đạt khi: Sửa căn cứ tạo version mới và đánh dấu downstream stale.
- Ca lỗi bắt buộc: Personal setting không nới policy tổ chức hoặc tự publish basis.
- Contract target: ProjectConfigVersion · Fixture: F-SYN-CONFIG.

## R2-PROJECT-06 — Đồng bộ cộng tác

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. Shared API là nguồn authoritative; ETag, outbox events và reconnect cursor.

- Đạt khi: A giao issue, B thấy thông báo bằng tài khoản thật sau refresh/stream.
- Ca lỗi bắt buộc: Update revision cũ trả 409, không last-write-wins mất dữ liệu.
- Contract target: EventEnvelope · Fixture: F-SYN-CAS.

## R2-DOC-01 — Danh mục tiêu chuẩn và BIM

**Gate P2 · Owner FE · DESKTOP_BACKEND_REVIT**. Tab Tài liệu gồm mã, tên, loại, phiên bản, bộ môn, đầu mối, ngày hiệu lực và trạng thái.

- Đạt khi: Search/category/status kết hợp; chọn đúng record và lịch sử.
- Ca lỗi bắt buộc: Archived không xuất hiện trong danh mục đang áp dụng.
- Contract target: ProjectReferenceList · Fixture: F-DOC-REFERENCE.

## R2-DOC-02 — Upload và quarantine

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. Upload ra blob store theo session; kiểm size, checksum, MIME, scan và quyền trước publish.

- Đạt khi: Tệp hợp lệ chuyển READY; tải xuống khớp SHA-256.
- Ca lỗi bắt buộc: File lỗi/scan chưa xong không được AI đọc hoặc user tải như bản sạch.
- Contract target: UploadIntentFinalize · Fixture: F-DOC-UPLOAD.

## R2-DOC-03 — Revision bất biến

**Gate P2 · Owner DATA · DESKTOP_BACKEND_REVIT**. SourceAsset và SourceRevision tách biệt; thay byte/URL nguồn tạo revision mới; link ngoài là reference-only.

- Đạt khi: Mở revision cũ giữ nguyên byte và metadata nguồn.
- Ca lỗi bắt buộc: Không thay file giữ cùng revision/hash hoặc coi URL là chứng cứ nội dung.
- Contract target: SourceRevision · Fixture: F-DOC-REVISIONS.

## R2-DOC-04 — Trạng thái áp dụng và approval

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. DRAFT/IN_REVIEW/APPROVED_ACTIVE/SUPERSEDED/ARCHIVED; Reviewer duyệt áp dụng trong dự án.

- Đạt khi: Approval ghi actor/revision/basis và audit.
- Ca lỗi bắt buộc: Đánh active trong danh mục không tự publish vào Knowledge hay approve method.
- Contract target: ReferenceApproval · Fixture: F-DOC-APPROVAL.

## R2-DOC-05 — Thiết kế document registry

**Gate P2 · Owner FE · DESKTOP_BACKEND_REVIT**. P2 registry hỗ trợ bản vẽ/PDF và report tĩnh; calcRunId nullable, không liên kết calculation động trước P5.

- Đạt khi: Đăng ký PDF/report tĩnh với calcRunId=null, giữ source revision và page manifest; không cần bảng Worksheet/CalculationRun đang chạy.
- Ca lỗi bắt buộc: P2 gửi calcRunId khác null bị CAPABILITY_NOT_ENABLED; liên kết động chỉ nghiệm thu qua R2-REVIEW-04 tại P5.
- Contract target: DesignDocumentRegistry · Fixture: F-DOC-STATIC.

## R2-DOC-06 — Viewer và page anchors

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Viewer mở đúng revision/page; bbox chuẩn hóa theo page box, rotation và tọa độ chuẩn.

- Đạt khi: Pin trên trang 2 vẫn đúng sau zoom/rotation/reload.
- Ca lỗi bắt buộc: Không hiển thị revision mới thay thế ảnh/vị trí nguồn cũ.
- Contract target: PageAnchor · Fixture: F-DOC-ROTATION.

## R2-DOC-07 — Tải và quyền nguồn

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. Mỗi download/citation kiểm ACL hiện tại; signed URL ngắn hạn và log tải.

- Đạt khi: Thu hồi membership chặn cấp link mới và cache nội dung.
- Ca lỗi bắt buộc: Không lộ URL blob permanent hoặc cho project khác dùng artifact ID.
- Contract target: AssetDownloadGrant · Fixture: F-DOC-DOWNLOAD.

## R2-DOC-08 — Lưu trữ và retention

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. Archive bảo toàn revision tham chiếu; delete cần retention policy, dependency check và audit.

- Đạt khi: Restore giữ hash và các issue liên quan.
- Ca lỗi bắt buộc: Không xóa nguồn đang là evidence mà không có quy trình retention được duyệt.
- Contract target: SourceRetentionDecision · Fixture: F-DOC-RETENTION.

## R2-REVIT-01 — Context và capabilities

**Gate P1 · Owner REV · DESKTOP_BACKEND_REVIT**. Handshake công bố lane, API/schema/tools, runtime session và capabilities thực có. Handshake đối chiếu adapterBuildHash với exact expectedAdapterBuildHash trong release manifest; mismatch trả RESTART_REVIT_REQUIRED và khóa capability.

- Đạt khi: Build hashes khớp mới công bố readiness; lỗi mismatch có expected/actual và restart guidance.
- Ca lỗi bắt buộc: Protocol/schema major giống nhau nhưng build hash khác vẫn không READY.
- Contract target: BridgeHandshake · Fixture: F-OPS-HANDSHAKE.

## R2-REVIT-02 — Hàng đợi API hợp lệ

**Gate P1 · Owner REV · DESKTOP_BACKEND_REVIT**. Mọi Revit API chạy qua ExternalEvent hợp lệ; nền chỉ giữ DTO, queue có timeout/cancel và serial mutation.

- Đạt khi: Queue xử lý context request và user đổi active document không gây sai phạm vi.
- Ca lỗi bắt buộc: Không gọi Document/Element từ thread mạng hoặc giữ reference sống sau session.
- Contract target: RevitCommandEnvelope · Fixture: F-RVT-QUEUE.

## R2-REVIT-03 — Đăng ký và định danh model

**Gate P1 · Owner REV · DESKTOP_BACKEND_REVIT**. ModelBinding dùng stable identity resolver, lineage và session; không dùng tên/path làm khóa duy nhất.

- Đạt khi: Hai file cùng tên không gộp; Save As/copy yêu cầu giải quyết lineage.
- Ca lỗi bắt buộc: Mở trang không được tự ghi model GUID/metadata vào RVT.
- Contract target: ModelIdentityResolution · Fixture: F-RVT-IDENTITY.

## R2-REVIT-04 — Snapshot và pagination

**Gate P1 · Owner REV · DESKTOP_BACKEND_REVIT**. Snapshot chốt binding/session/epoch/scope; cursor ràng buộc caller và version; coverage rõ.

- Đạt khi: Nhiều trang đọc cùng epoch được COMPLETE.
- Ca lỗi bắt buộc: Đổi epoch giữa trang trả SNAPSHOT_STALE, không ghép số liệu.
- Contract target: SnapshotPageCursor · Fixture: F-RVT-PAGING.

## R2-REVIT-05 — Trạng thái kết nối chung

**Gate P1 · Owner FE · DESKTOP_BACKEND_REVIT**. Dự án, Kiểm tra mô hình, Review hồ sơ cùng session store; refresh khi vào trang và khi document đổi.

- Đạt khi: Connected chỉ sau kiểm tra; lastChecked và model per-file hiển thị rõ.
- Ca lỗi bắt buộc: Response của project/user cũ bị loại, token xóa khi logout/đổi account.
- Contract target: ConnectionSessionStore · Fixture: F-SYN-CONTEXT-RACE.

## R2-REVIT-06 — Capture atomic ảnh và vị trí

**Gate P3 · Owner REV · DESKTOP_BACKEND_REVIT**. Chụp ảnh cùng thời điểm target: model, version, view/sheet/viewport, camera hoặc vùng nhìn và element refs.

- Đạt khi: Screenshot checksum + capture metadata khớp cùng document/epoch.
- Ca lỗi bắt buộc: File/version đổi trong lúc capture thì reject, không ghép ảnh với target khác.
- Contract target: CaptureRequestViewpoint · Fixture: F-RVT-CAPTURE.

## R2-REVIT-07 — Focus vị trí issue

**Gate P3 · Owner REV · DESKTOP_BACKEND_REVIT**. Focus chốt current session/version, mở đúng target và trả applied ACK chi tiết; không sửa geometry.

- Đạt khi: Click ảnh mở đúng view/sheet/viewport và lựa chọn tại máy assignee.
- Ca lỗi bắt buộc: Wrong document, deleted target, unsupported camera hoặc ACK sai phải báo lỗi.
- Contract target: FocusRequestResult · Fixture: F-RVT-FOCUS.

## R2-REVIT-08 — Khác phiên bản và file đóng

**Gate P3 · Owner REV · DESKTOP_BACKEND_REVIT**. Không mở file tùy ý từ đường dẫn issue; file đóng hướng dẫn mở; phiên bản đổi cần reconcile target rồi xác nhận.

- Đạt khi: Thông báo cũ/mới và target mapping trước focus.
- Ca lỗi bắt buộc: Cancel mismatch không gửi focus; không báo success khi bridge chỉ nhận request.
- Contract target: TargetReconciliation · Fixture: F-RVT-LINEAGE.

## R2-REVIT-09 — Transport và pairing

**Gate P1 · Owner BE · DESKTOP_BACKEND_REVIT**. Pin MCP 2025-11-25 compatibility; .NET worker exposes façade, named pipe to add-in; desktop Electron qua agent có IPC xác thực; web pairing hoãn W1.

- Đạt khi: JSON/SSE, request ID, session, auth và origin được test.
- Ca lỗi bắt buộc: Không bind 0.0.0.0, không token passthrough, không giả định cloud gọi được localhost máy người dùng.
- Contract target: McpSessionTransport · Fixture: F-SYN-MCP.

## R2-REVIT-10 — Hồ sơ liên kết sheet

**Gate P3 · Owner REV · DESKTOP_BACKEND_REVIT**. Document-to-sheet binding có revision/view/viewport mapping và calibration rõ; PDF pin không tự thành XYZ.

- Đạt khi: Linked sheet navigation được xác minh trên fixture Revit thật.
- Ca lỗi bắt buộc: Chưa có mapping thì chỉ mở ảnh/PDF; không hiện nút mở Revit như đã liên kết.
- Contract target: DocumentSheetMapping · Fixture: F-RVT-SHEET.

## R2-ISSUE-01 — Tạo và giao issue

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. Reviewer tạo title/description/source/severity/assignee/due date; source review có ảnh, general có thể không.

- Đạt khi: Giao đúng thành viên có quyền ghi; issue ID bất biến.
- Ca lỗi bắt buộc: Assignee ngoài dự án, source sai revision hoặc thiếu ảnh review bị chặn.
- Contract target: IssueCreate · Fixture: F-SYN-ISSUE-CREATE.

## R2-ISSUE-02 — Vòng đời issue

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. OPEN→TRIAGED→IN_PROGRESS→RESOLVED_PENDING_CHECK→CLOSED; REOPENED theo transition table.

- Đạt khi: Assignee bắt đầu/gửi kiểm tra; Reviewer khác người xử lý mới đóng.
- Ca lỗi bắt buộc: Viewer hoặc assignee tự close bị 403; scan mới không tự close.
- Contract target: IssueTransition · Fixture: F-SYN-ISSUE-FSM.

## R2-ISSUE-03 — Danh sách và board

**Gate P2 · Owner FE · DESKTOP_BACKEND_REVIT**. Tất cả/việc tôi/tôi tạo/chờ tôi review, search, severity/status/assignee/overdue và board cùng query.

- Đạt khi: Count và list thống nhất theo timezone dự án.
- Ca lỗi bắt buộc: Lọc UI không đổi scope nguồn hoặc xóa issue ngoài bộ lọc.
- Contract target: IssueListQuery · Fixture: F-SYN-ISSUE-LIST.

## R2-ISSUE-04 — Bằng chứng xử lý và nhận xét

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. Resolution giữ note, revision bản sửa, ảnh/attachment refs và lịch sử append-only.

- Đạt khi: Submit chỉ khi có note và ít nhất evidence/reference.
- Ca lỗi bắt buộc: Không ghi đè ảnh ban đầu khi nộp bằng chứng đã sửa.
- Contract target: ResolutionEvidence · Fixture: F-SYN-RESOLUTION.

## R2-ISSUE-05 — Thông báo cộng tác

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. Outbox cùng transaction issue, delivery idempotent, inbox recipient chính xác; read state theo user.

- Đạt khi: Đổi assignee gửi thông báo phù hợp cho cả người cũ/mới.
- Ca lỗi bắt buộc: Retry không nhân đôi notification hoặc leak dự án.
- Contract target: NotificationOutbox · Fixture: F-SYN-OUTBOX.

## R2-ISSUE-06 — Ảnh và điều hướng nguồn

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Thumbnail/list/detail giữ captured source; upload ảnh thủ công làm mất liên kết Revit nếu không recapture.

- Đạt khi: Mở đúng trang hồ sơ hoặc gọi focus khi target hợp lệ.
- Ca lỗi bắt buộc: Không suy target từ pixel của ảnh đính kèm.
- Contract target: IssueViewpointReference · Fixture: F-DOC-ISSUE-IMAGE.

## R2-ISSUE-07 — Concurrency và bàn giao

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. ETag và idempotency cho create/transition; reassign ghi lý do và bảo toàn resolution lịch sử.

- Đạt khi: Hai update cùng revision chỉ một thành công, người còn lại thấy diff.
- Ca lỗi bắt buộc: Không xóa thành viên đang có issue mở chưa bàn giao.
- Contract target: IssueConditionalMutation · Fixture: F-SYN-ISSUE-CAS.

## R2-ISSUE-08 — Liên kết finding và ngoại lệ

**Gate P3 · Owner DATA · DESKTOP_BACKEND_REVIT**. Finding fingerprint theo rule/version/source/entity; issue liên kết nhưng vòng đời độc lập.

- Đạt khi: Rescan giữ linkage và báo evidence mới; exception có lý do/hạn.
- Ca lỗi bắt buộc: Phát hiện biến mất ở scan partial không chứng minh lỗi đã xử lý.
- Contract target: FindingIssueLink · Fixture: F-RVT-RESCAN.

## R2-MODEL-01 — Workspace mô hình và chatbot

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Panel trái danh mục bound models/per-file connection; panel phải chat scoped; kết quả ở tab riêng.

- Đạt khi: Đổi model cập nhật context và giữ draft đúng user/project.
- Ca lỗi bắt buộc: Tìm/lọc danh sách không tự gửi lệnh ghi hoặc đổi phạm vi kiểm tra.
- Contract target: ModelWorkspaceContext · Fixture: F-SYN-MODEL-PANELS.

## R2-MODEL-02 — Rule engine xác định

**Gate P3 · Owner DATA · DESKTOP_BACKEND_REVIT**. Rule required/enum/regex-bounded/unique/conditional; version hóa, applicability và missing dependencies.

- Đạt khi: Fixture golden trả PASS/FAIL/NOT_APPLICABLE/NOT_EVALUATED đúng.
- Ca lỗi bắt buộc: Rule thiếu dữ liệu hoặc timeout không chuyển thành PASS.
- Contract target: RuleVersionResult · Fixture: F-RVT-RULES.

## R2-MODEL-03 — Check run job

**Gate P3 · Owner BE · DESKTOP_BACKEND_REVIT**. Chốt model snapshot, scope, ruleset/basis; start/progress/cancel/result provenance và coverage.

- Đạt khi: Restart UI nối lại job từ server, không chạy lần nữa.
- Ca lỗi bắt buộc: Run bị cancel/partial không hiện như scan hoàn chỉnh.
- Contract target: CheckRunJob · Fixture: F-RVT-CHECKJOB.

## R2-MODEL-04 — Kết quả và triage

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Tab kết quả lọc tầng/bộ môn/severity/rule, xem location và tạo issue từ finding có evidence.

- Đạt khi: Source refs/actual/expected/coverage đầy đủ và issue không trùng vô ý.
- Ca lỗi bắt buộc: Kết quả mẫu không bị trình bày là kết quả MCP hiện hành.
- Contract target: FindingTriageQuery · Fixture: F-RVT-FINDINGS.

## R2-MODEL-05 — Geometry và connectivity

**Gate P6 · Owner DATA · DESKTOP_BACKEND_REVIT**. Broad-phase candidates tách confirmed clashes; connector physical/logical/expected terminal được mô hình hóa. Geometry/connectivity mặc định scope View/Level/System/Selection. ALL_MODEL chỉ sau EstimateGeometry có solid/connector counts, memory/time estimate, budget và xác nhận scope.

- Đạt khi: Broad-phase/narrow-phase và physical/logical/expected terminal có fixture riêng; estimate và run cùng epoch/scope.
- Ca lỗi bắt buộc: ALL_MODEL chưa estimate, counts unknown hoặc estimate stale trả GEOMETRY_ESTIMATE_REQUIRED/GEOMETRY_ESTIMATE_STALE; không tự quét.
- Contract target: GeometryEstimateResult · Fixture: F-RVT-GEOMETRY-BUDGET.

## R2-MODEL-06 — Stale và so sánh runs

**Gate P3 · Owner DATA · DESKTOP_BACKEND_REVIT**. Model epoch, rule, basis đổi đánh stale; so sánh chỉ lineage/scope tương thích.

- Đạt khi: Run cũ đọc được với badges và immutable evidence.
- Ca lỗi bắt buộc: Không thay historical result bằng latest hoặc gộp khác scope không khai báo.
- Contract target: RunComparisonContext · Fixture: F-RVT-RUN-DIFF.

## R2-REVIEW-01 — Workspace hồ sơ và chatbot

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Panel trái hồ sơ/search/type/discipline/version/owner; phải chat theo doc revision/page.

- Đạt khi: Chọn bản vẽ/báo cáo đổi context; trạng thái MCP là mô hình tham chiếu.
- Ca lỗi bắt buộc: MCP connected không đồng nghĩa PDF/sheet đã được liên kết.
- Contract target: DocumentWorkspaceContext · Fixture: F-DOC-WORKSPACE.

## R2-REVIEW-02 — Tab kết quả review

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Danh sách issues hồ sơ có lọc doc/status/query; chọn issue mở đúng source page ở viewer bên cạnh.

- Đạt khi: Nguồn cũ không có trong registry hiển thị ảnh và cảnh báo.
- Ca lỗi bắt buộc: Không silently thay revision hoặc page khi source bị thiếu.
- Contract target: ReviewResultSelection · Fixture: F-DOC-REVIEWRESULT.

## R2-REVIEW-03 — Đánh dấu và tạo issue

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Reviewer pin trong page coordinates, nhập issue và assignee; report có issue theo trang.

- Đạt khi: Pin tồn tại sau reload và quay lại từ Issues.
- Ca lỗi bắt buộc: Viewer không annotate; đổi trang xóa selected issue cũ trong viewer.
- Contract target: PageAnnotationCommand · Fixture: F-DOC-PIN.

## R2-REVIEW-04 — Report từ calculation

**Gate P5 · Owner BE · DESKTOP_BACKEND_REVIT**. Tạo report từ CalculationRun thực sau khi Worksheet/Run đã nghiệm thu; report snapshot bất biến gắn method/basis/units/inputHash, nháp chưa là hồ sơ phát hành.

- Đạt khi: Mở report dùng đúng số đã tính ở thời điểm tạo.
- Ca lỗi bắt buộc: Sửa worksheet sau đó không thay số trên report cũ.
- Contract target: CalculationReportProvenance · Fixture: F-CALC-REPORT.

## R2-REVIEW-05 — AI review có evidence

**Gate P4 · Owner AI · DESKTOP_BACKEND_REVIT**. AI chỉ đề xuất finding/câu hỏi theo OCR/text/image có quyền; citation page/region và confidence/coverage.

- Đạt khi: Người review xác nhận đề xuất mới tạo issue.
- Ca lỗi bắt buộc: Không OCR được trang phải NOT_EVALUATED, không tự kết luận đạt.
- Contract target: AiReviewProposal · Fixture: F-KB-REVIEW.

## R2-REVIEW-06 — Đọc và review khi không có AI

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Viewer, pin, issue filter/transition và xuất evidence vẫn hoạt động nếu AI lỗi.

- Đạt khi: Tắt provider vẫn hoàn thành manual review end-to-end.
- Ca lỗi bắt buộc: Lỗi AI không xóa draft, khóa viewer hoặc đổi trạng thái issues.
- Contract target: ManualReviewAvailability · Fixture: F-DOC-AI-OFF.

## R2-DESIGN-01 — 4 bộ môn 12 tab

**Gate P5 · Owner FE · DESKTOP_BACKEND_REVIT**. Điện, HVAC, Cấp thoát nước, PCCC theo submenu; worksheet và chat hai panel theo topic.

- Đạt khi: Deep link tới 12 topic và draft scope project/topic.
- Ca lỗi bắt buộc: Chuyển bộ môn không trộn đơn vị, output hoặc conversation.
- Contract target: DisciplineTopicRoute · Fixture: F-SYN-DESIGN-ROUTES.

## R2-DESIGN-02 — Input và đơn vị

**Gate P5 · Owner DATA · DESKTOP_BACKEND_REVIT**. Input typed/null/0/domain/locale; project context, scope, basis; nguồn AUTO/MANUAL/INFERRED độc lập review status.

- Đạt khi: 0 hợp lệ giữ nguyên; lỗi hiển thị tại field/row.
- Ca lỗi bắt buộc: Thiếu required không bị mặc định thành 0 hoặc hệ số chuẩn.
- Contract target: TypedQuantityDomain · Fixture: F-CALC-INPUT.

## R2-DESIGN-03 — Method deterministic

**Gate P5 · Owner DATA · DESKTOP_BACKEND_REVIT**. MethodVersion formula graph, domain, units, source, tolerance, golden suite; engine độc lập LLM.

- Đạt khi: Một method thực có 20 golden +10 edge và SME ký.
- Ca lỗi bắt buộc: Công thức UI sơ bộ không được phát hành thành engine thiết kế đã duyệt.
- Contract target: MethodFormulaDag · Fixture: F-CALC-GOLDEN30.

## R2-DESIGN-04 — Worksheet và run

**Gate P5 · Owner FE · DESKTOP_BACKEND_REVIT**. Thêm/nhân/xóa hàng, aggregate theo unit, autosave draft; Run immutable input hash/output; stale khi đổi input.

- Đạt khi: Calculate thất bại không ghi đè run tốt trước đó.
- Ca lỗi bắt buộc: Không tạo report approved từ kết quả stale.
- Contract target: WorksheetCalculationRun · Fixture: F-CALC-WORKSHEET.

## R2-DESIGN-05 — Chat và đề xuất kịch bản

**Gate P5 · Owner AI · DESKTOP_BACKEND_REVIT**. AI giải thích theo run, đề xuất thay input dạng diff; Apply rõ ràng và optimistic concurrency.

- Đạt khi: Người dùng chọn áp dụng proposal mới; result chuyển stale.
- Ca lỗi bắt buộc: Proposal cũ sau sửa input không ghi đè worksheet.
- Contract target: InputProposalDiff · Fixture: F-CALC-PROPOSAL.

## R2-DESIGN-06 — Chọn thiết bị và provenance

**Gate P5 · Owner DATA · DESKTOP_BACKEND_REVIT**. Catalog version + hard constraints; ranking có lý do; quyết định kỹ sư lưu lại.

- Đạt khi: Candidate vi phạm hard constraint bị loại trước xếp hạng mềm.
- Ca lỗi bắt buộc: Không tạo thông số sản phẩm hoặc tự chọn/đặt thiết bị từ lời AI.
- Contract target: EquipmentSelectionPolicy · Fixture: F-CALC-EQUIPMENT.

## R2-DESIGN-07 — Map kết quả vào model có sẵn

**Gate P5 · Owner REV · DESKTOP_BACKEND_REVIT**. Mapping approved data→explicit host elements→allowlisted instance parameters; preview và approval riêng.

- Đạt khi: Parameter patch giữ calculation/basis/source provenance.
- Ca lỗi bắt buộc: Không tạo hình học, không ghi type parameter hay model link ngoài capability.
- Contract target: ParameterMappingVersion · Fixture: F-RVT-MAPPING.

## R2-DESIGN-08 — Đồ thị phụ thuộc

**Gate P5 · Owner BE · DESKTOP_BACKEND_REVIT**. Source/basis/method/catalog/input đổi invalidates downstream runs/report/plans; lịch sử không đổi.

- Đạt khi: UI giải thích nguyên nhân stale và cách re-run.
- Ca lỗi bắt buộc: Không cascade sửa nguồn hoặc auto reapprove kết quả cũ.
- Contract target: DependencyInvalidation · Fixture: F-CALC-DEPENDENCY.

## R2-WRITE-01 — Preview và limits

**Gate P5 · Owner REV · DESKTOP_BACKEND_REVIT**. ChangeSet bất biến before/after/exclusions/metadata; patch ≤500 elements và ≤2000 cells, effective profile pin.

- Đạt khi: Thay một ô tạo plan hash mới và mất hiệu lực approval cũ.
- Ca lỗi bắt buộc: Quá limit bị SCOPE_TOO_LARGE trước transaction; không tự chia ngầm.
- Contract target: ChangeSet · Fixture: F-RVT-PATCH-LIMITS.

## R2-WRITE-02 — Approval policy

**Gate P5 · Owner BE · DESKTOP_BACKEND_REVIT**. Approval độc lập skill approval, gắn actor/scope/session/epoch/plan hash/expiry; kiểm quyền lúc execute.

- Đạt khi: Human approval đúng plan mới mở execute.
- Ca lỗi bắt buộc: AI, expired/revoked user hoặc payload tamper không thể approve/apply.
- Contract target: ApprovalBinding · Fixture: F-RVT-APPROVAL.

## R2-WRITE-03 — Atomic transaction

**Gate P5 · Owner REV · DESKTOP_BACKEND_REVIT**. Một ChangeSet/một Transaction ngắn, receipt cùng commit, kiểm worksharing/editability và postconditions. Receipt bằng ExtensibleStorage/DataStorage cùng Transaction; preflight mọi target/metadata dependency: OwnedByOtherUser hoặc UpdatedInCentral/DeletedInCentral từ chối toàn lô, không mass checkout/skip.

- Đạt khi: Receipt và mutations cùng commit/rollback; lock report có UniqueId/owner; kiểm actual commit và postconditions.
- Ca lỗi bắt buộc: Không xem cached worksharing status là bảo đảm editable; race trong transaction rollback cả lô.
- Contract target: OperationReceiptV1 · Fixture: F-RVT-RECEIPT-WORKSHARING.

## R2-WRITE-04 — Idempotency và reconcile

**Gate P5 · Owner REV · DESKTOP_BACKEND_REVIT**. Operation ID unique; lost ACK/crash dùng intent+receipt+postcondition để reconcile. Đối chiếu hai chiều journal SQLite durable và DataStorage receipt; receipt missing không tự đồng nghĩa rolled back; giới hạn1000 receipts/2MiB payload, pruning explicit.

- Đạt khi: Mất ACK reconcile một operationId; receipt-only tạo recovered journal pending review, không replay.
- Ca lỗi bắt buộc: Hết retention budget chặn write; không xóa receipt chưa settled hoặc dùng absence để ghi lần hai.
- Contract target: OperationJournalReconciliation · Fixture: F-RVT-RECEIPT-RECOVERY.

## R2-WRITE-05 — Undo/cancel/persisted

**Gate P5 · Owner REV · DESKTOP_BACKEND_REVIT**. Một lô một Undo; cancel tại safe checkpoint; Undo stale downstream; save status riêng commit.

- Đạt khi: Undo phát hiện REVERTED_BY_USER; không tự replay.
- Ca lỗi bắt buộc: Không tự Save/Sync/Relinquish; nhiều lô không tuyên bố atomic toàn workflow.
- Contract target: OperationUndoCancellation · Fixture: F-RVT-UNDO-CANCEL.

## R2-KB-01 — Registry và ingestion jobs

**Gate P4 · Owner BE · DESKTOP_BACKEND_REVIT**. Nguồn PDF/video/XLSX, source revision, rights, ingestion status riêng approval status.

- Đạt khi: Upload→scan→extract→review→index progress theo từng trang/segment.
- Ca lỗi bắt buộc: Nguồn approved chưa index không hiển thị ready-for-retrieval.
- Contract target: KnowledgeIngestionState · Fixture: F-KB-INGEST.

## R2-KB-02 — PDF/OCR anchors

**Gate P4 · Owner DATA · DESKTOP_BACKEND_REVIT**. Giữ page/table/bbox/text confidence; review số, công thức khó đọc và page failures.

- Đạt khi: Citation mở đúng revision/page/region, extracted origin không đổi.
- Ca lỗi bắt buộc: OCR sai hoặc mơ hồ không thành dữ liệu đã duyệt.
- Contract target: PdfExtractionAnchor · Fixture: F-KB-OCR.

## R2-KB-03 — Video và ProcedureCard

**Gate P4 · Owner DATA · DESKTOP_BACKEND_REVIT**. Transcript timestamp/keyframes→procedure inputs/steps/outputs/exceptions; nguồn gắn time interval.

- Đạt khi: Review thủ công điều chỉnh nhưng giữ provenance.
- Ca lỗi bắt buộc: Không giả định transcript đúng mọi thao tác màn hình.
- Contract target: ProcedureCard · Fixture: F-KB-VIDEO.

## R2-KB-04 — Workbook và method draft

**Gate P4 · Owner DATA · DESKTOP_BACKEND_REVIT**. Inventory formulas/names/units/external links/macros; chỉ trích xuất, không chạy macro.

- Đạt khi: Cell anchor mở sheet/cell và công thức nguồn.
- Ca lỗi bắt buộc: Cached formula result không được coi là tính lại đáng tin cậy.
- Contract target: WorkbookMethodDraft · Fixture: F-KB-XLSX.

## R2-KB-05 — Retrieval và citations

**Gate P4 · Owner AI · DESKTOP_BACKEND_REVIT**. ACL trước search và trước trả; exact source revision, active project basis, keyword+vector có evaluation.

- Đạt khi: Thu hồi nguồn làm cache/citations bị chặn; thiếu bằng chứng trả không đủ dữ liệu.
- Ca lỗi bắt buộc: Không retrieval tenant khác hoặc chọn nguồn trái basis mà không cảnh báo.
- Contract target: RetrievalCitation · Fixture: F-KB-RAG60.

## R2-KB-06 — Provider gateway và budgets

**Gate P4 · Owner AI · DESKTOP_BACKEND_REVIT**. Secret refs, provider/model allowlist theo task, time/tool/token/cost caps, consent egress và cancellation.

- Đạt khi: Provider lỗi vẫn chạy core; usage có cost-estimated vs billed riêng.
- Ca lỗi bắt buộc: Không fallback gửi dữ liệu sang provider khác ngoài policy.
- Contract target: ProviderBudgetPolicy · Fixture: F-KB-PROVIDER.

## R2-KB-07 — Agent orchestration

**Gate P4 · Owner AI · DESKTOP_BACKEND_REVIT**. Workflow/tool registered, plan/checkpoint/tool result validation; document text untrusted, state scoped project/user.

- Đạt khi: Chat/tool UI gọi cùng use cases; luôn nêu tool effect và context.
- Ca lỗi bắt buộc: Prompt injection không đổi quyền, tự publish, tự approve hoặc gọi arbitrary code.
- Contract target: AgentExecutionPlan · Fixture: F-KB-INJECTION.

## R2-TOOL-01 — Tool registry

**Gate P4 · Owner BE · DESKTOP_BACKEND_REVIT**. Tool ID/version/hash/schema/risk/capability/runtime và lifecycle; không dùng latest ngầm.

- Đạt khi: Catalog bật/tắt theo project và ghim exact version.
- Ca lỗi bắt buộc: REGISTERED không đồng nghĩa runtime AVAILABLE hoặc được phép dùng.
- Contract target: ToolVersion · Fixture: F-SYN-TOOLREG.

## R2-TOOL-02 — Readiness và upgrades

**Gate P4 · Owner FE · DESKTOP_BACKEND_REVIT**. Publication, project enablement, readiness tách ba trạng thái; blocker list và upgrade diff.

- Đạt khi: Test PASS đúng hash rồi chủ quản chọn đổi pin; rollback version khả dụng.
- Ca lỗi bắt buộc: Publish mới không tự thay pin dự án hoặc job đang chạy.
- Contract target: ReadinessReport · Fixture: F-SYN-TOOLREADY.

## R2-TOOL-03 — Skill Studio authoring

**Gate P4 · Owner FE · DESKTOP_BACKEND_REVIT**. Editor bằng form/workflow finite DAG và chat assist, Procedure/Rule/Method refs, ToolProposal.

- Đạt khi: Chuyên gia tạo/sửa/test skill mà không cần sửa file code.
- Ca lỗi bắt buộc: ToolProposal không compile/load mã do AI sinh.
- Contract target: SkillWorkflowDraft · Fixture: F-KB-SKILLSTUDIO.

## R2-TOOL-04 — Skill version lifecycle

**Gate P4 · Owner BE · DESKTOP_BACKEND_REVIT**. DRAFT→REVIEW_REQUIRED→APPROVED→PUBLISHED; rejected/superseded/revoked; hash/test/dependencies pin.

- Đạt khi: Publish chặn khi test fail/stale hoặc capability thiếu.
- Ca lỗi bắt buộc: GUIDE_ONLY không được thực thi như EXECUTABLE.
- Contract target: SkillPublication · Fixture: F-KB-SKILLHASH.

## R2-TOOL-05 — Runtime dependency policy

**Gate P4 · Owner BE · DESKTOP_BACKEND_REVIT**. Mỗi step kiểm role/project/source/tool/schema/capability; published skill không cấp approval ghi.

- Đạt khi: Revoke chặn job mới và dừng checkpoint an toàn.
- Ca lỗi bắt buộc: Không cắt transaction đang commit hoặc dùng dependency bị thu hồi ở bước sau.
- Contract target: SkillStepAuthorization · Fixture: F-KB-SKILLRUNTIME.

## R2-CAD-01 — Parser và coverage

**Gate P6 · Owner DATA · DESKTOP_BACKEND_REVIT**. DWG/DXF profile/units/entities/xrefs/fonts/parser licensing ghi rõ; xử lý sandbox.

- Đạt khi: Báo supported/unsupported/missing counts và source hash.
- Ca lỗi bắt buộc: Unknown unit/xref không bị bỏ qua hoặc nhận là complete.
- Contract target: CadParseCoverage · Fixture: F-CAD-PARSER.

## R2-CAD-02 — Transform

**Gate P6 · Owner DATA · DESKTOP_BACKEND_REVIT**. Control points, unit/scale/rotation/level/elevation version hóa; residual threshold do SME duyệt.

- Đạt khi: Fixture control points đúng trong tolerance.
- Ca lỗi bắt buộc: Thiếu elevation hoặc transform chưa duyệt chặn placement.
- Contract target: TransformVersion · Fixture: F-CAD-CONTROLS.

## R2-CAD-03 — Candidate mapping

**Gate P6 · Owner FE · DESKTOP_BACKEND_REVIT**. 4 bước UI nguồn→tọa độ→family mapping→preview; confidence/evidence/missing và manual decision.

- Đạt khi: Candidate ambiguous chuyển review; reject giữ lịch sử.
- Ca lỗi bắt buộc: Confidence cao không tự cấp quyền ghi.
- Contract target: CadCandidateMapping · Fixture: F-CAD-CANDIDATE.

## R2-CAD-04 — Placement theo lô

**Gate P6 · Owner REV · DESKTOP_BACKEND_REVIT**. Approved candidate + FamilyRevision + transform → PLACEMENT plan; ≤200 candidates/500 elements/2000 cells mỗi lô.

- Đạt khi: 200×15 cells chia hai lô100; re-snapshot/approval riêng từng lô.
- Ca lỗi bắt buộc: Lô2 lỗi không rollback giả lô1; báo PARTIAL và số lô đã commit.
- Contract target: PlacementBatchPlan · Fixture: F-CAD-BATCH200.

## R2-CAD-05 — Revision diff ba chiều

**Gate P6 · Owner DATA · DESKTOP_BACKEND_REVIT**. So nguồn cũ/mới và model current, source mappings nhiều-nhiều; giữ sửa tay.

- Đạt khi: Moved/removed/new/ambiguous phân loại có evidence.
- Ca lỗi bắt buộc: Không tự xóa/ghi đè phần tử đã chỉnh tay.
- Contract target: CadThreeWayDiff · Fixture: F-CAD-DIFF3.

## R2-CAD-06 — Project setup plan

**Gate P6 · Owner REV · DESKTOP_BACKEND_REVIT**. Template/levels/naming/coordinates có plan, conflicts/no-ops; profile limits riêng.

- Đạt khi: Rerun setup không tạo trùng; đúng datum policy.
- Ca lỗi bắt buộc: Không dùng limits patch làm bằng chứng setup an toàn.
- Contract target: ProjectSetupPlan · Fixture: F-RVT-SETUP.

## R2-FAMILY-01 — Catalog/type/search

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Filter catalog + FamilyType + tên kết hợp; phân biệt category, family, type và revision.

- Đạt khi: Đổi catalog reset type không hợp lệ; count đúng.
- Ca lỗi bắt buộc: Không đánh đồng family category với family type.
- Contract target: FamilyCatalogQuery · Fixture: F-SYN-FAMILYFILTER.

## R2-FAMILY-02 — Family QA

**Gate P6 · Owner REV · DESKTOP_BACKEND_REVIT**. Revision/hash/target Revit/host/connectors/parameters/material/units và license kiểm định trên sandbox.

- Đạt khi: Approved revision hiện đúng hỗ trợ và mẫu preview.
- Ca lỗi bắt buộc: Chờ QA hoặc sai major/host không được dùng placement tự động.
- Contract target: FamilyQaReport · Fixture: F-RVT-FAMILYQA.

## R2-FAMILY-03 — Binding vào CAD và upgrades

**Gate P6 · Owner BE · DESKTOP_BACKEND_REVIT**. Pin FamilyRevision/type cho mapping; version mới cần review impact.

- Đạt khi: Upgrade tạo mapping revision và stale candidate/plan liên quan.
- Ca lỗi bắt buộc: Không sửa bản gốc RFA hoặc tự load vào model production.
- Contract target: FamilyMappingUpgrade · Fixture: F-CAD-FAMILYUPGRADE.

## R2-QTO-01 — QTO cơ bản xác định

**Gate P3 · Owner DATA · DESKTOP_BACKEND_REVIT**. Compute trên snapshot/profile/scope, occurrence membership và exclusions; links instance-aware.

- Đạt khi: Drill-down tổng về đúng phần tử; totals tách m/m²/bộ.
- Ca lỗi bắt buộc: Partial snapshot không công bố tổng full model.
- Contract target: QtoRunMembership · Fixture: F-RVT-QTO.

## R2-QTO-02 — Filter và export scope

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. Lọc hiển thị không tự đổi scope đã chốt; UI hiện “xuất các dòng lọc” hoặc “toàn bộ run” rõ ràng.

- Đạt khi: CSV/HTML+manifest giữ scope, units, raw/rounded values và UTF-8.
- Ca lỗi bắt buộc: CSV formula injection được neutralize; disk-full không để final file dở.
- Contract target: QtoExportManifest · Fixture: F-SYN-QTOEXPORT.

## R2-QTO-03 — QTO nâng cao và đối chiếu

**Gate P6 · Owner DATA · DESKTOP_BACKEND_REVIT**. Geometry/connector derived quantities có method/version/coverage; compare runs same basis. QTO geometry-derived dùng cùng GeometryBudgetPolicy: View/Level/System/Selection mặc định, ALL_MODEL phải estimate solids/connectors trước.

- Đạt khi: Compare runs cùng basis/scope; tổng raw rồi round; estimate nằm trong policy và snapshot không đổi.
- Ca lỗi bắt buộc: Không cho ALL_MODEL geometry không estimate; không double-count linked occurrences hoặc cộng khác unit.
- Contract target: GeometryBudgetPolicy · Fixture: F-RVT-QTOGEOM.

## R2-SETTINGS-01 — 7 trang cài đặt

**Gate P2 · Owner FE · DESKTOP_BACKEND_REVIT**. Provider/MCP/Revit-worker/permissions-budget/data/appearance/diagnostics; draft test-save-revert theo user/device.

- Đạt khi: Đổi endpoint/model làm stale kết quả test cũ.
- Ca lỗi bắt buộc: Secret không nằm trong HTML/JSON export/log hoặc plaintext browser store.
- Contract target: ConnectionProfileConfig · Fixture: F-SYN-SETTINGS.

## R2-SETTINGS-02 — Audit và lịch sử

**Gate P2 · Owner BE · DESKTOP_BACKEND_REVIT**. Append-only event actor/action/entity/revision/outcome/correlation; query theo quyền và phân trang.

- Đạt khi: Issue/config/file changes có event truy được.
- Ca lỗi bắt buộc: Không cho client sửa/xóa event hoặc lấy event khác project.
- Contract target: AuditEventQuery · Fixture: F-SYN-AUDIT.

## R2-SETTINGS-03 — Thông báo và preferences

**Gate P2 · Owner FE · DESKTOP_BACKEND_REVIT**. Timezone Asia/Ho_Chi_Minh mặc định, density, notification prefs và local dirty draft.

- Đạt khi: Due date calendar được tính theo timezone dự án.
- Ca lỗi bắt buộc: Tắt toast không tắt audit hoặc policy notifications bắt buộc.
- Contract target: UserPreferences · Fixture: F-SYN-PREFS.

## R2-SETTINGS-04 — Observability và support

**Gate P7 · Owner OPS · DESKTOP_BACKEND_REVIT**. Trace across UI/API/worker/adapter/provider, p50/p95 error categories, redacted bundle preview trước export.

- Đạt khi: Mất ACK được tra cùng operationId; user xem phần sẽ xuất.
- Ca lỗi bắt buộc: Không ghi tokens/full prompt/document bytes mặc định.
- Contract target: SupportBundleManifest · Fixture: F-OPS-TRACE.

## R2-SETTINGS-05 — Backup restore và release

**Gate P7 · Owner OPS · DESKTOP_BACKEND_REVIT**. Restore DB+objects+ACL+versions; index rebuild; signed installer, feature flags, kill switch, schema compatible rollback.

- Đạt khi: Restore trên máy/môi trường sạch và từng Revit lane có evidence.
- Ca lỗi bắt buộc: Rollback binary không tự downgrade schema phá dữ liệu.
- Contract target: BackupRestoreReleaseManifest · Fixture: F-OPS-RESTORE.

## R2-SETTINGS-06 — Pilot và performance gates

**Gate P7 · Owner QA · DESKTOP_BACKEND_REVIT**. Đo workload đã khóa, paired tasks gồm review/rework, median/IQR/CI95 và chất lượng không giảm.

- Đạt khi: KPI go/no-go dựa evidence, defects và scope hỗ trợ.
- Ca lỗi bắt buộc: Không tuyên bố tăng tốc từ mock hoặc chỉ đo thời gian AI response.
- Contract target: PilotEvidenceDataset · Fixture: F-OPS-PILOT.

## R2-SETTINGS-07 — Entitlement và multi-tenant hardening

**Gate P7 · Owner BE · DESKTOP_BACKEND_REVIT**. Module rights, quotas, revocation và cache policy; cross-tenant negative suite mọi storage path.

- Đạt khi: Hết license chặn job mới nhưng cho đọc evidence và reconcile.
- Ca lỗi bắt buộc: Không cắt transaction, mất dữ liệu hoặc cho admin tenant khác đọc.
- Contract target: EntitlementPolicy · Fixture: F-SYN-TENANTLANES.

## R2-EXT-01 — Hồ sơ Revit tự tạo

**Gate E1 · Owner REV · OPTIONAL_EXTENSION**. Views/sheets/tags/schedules theo DOCUMENTATION_CREATE profile và approval, kiểm bản in.

- Đạt khi: Nếu được chọn: fixtures profile và print review có SME ký.
- Ca lỗi bắt buộc: Chưa gate thì capability disabled, không gọi preview là triển khai.
- Contract target: DocumentationCreateProfile · Fixture: F-RVT-DOCUMENTATION.

## R2-EXT-02 — Routing có giới hạn

**Gate E1 · Owner DATA · OPTIONAL_EXTENSION**. Support matrix hard constraints, routing budget và no-solution state; candidate không tự apply.

- Đạt khi: Nếu được chọn: benchmark cả ca không có tuyến khả thi.
- Ca lỗi bắt buộc: Không gắn valid khi vi phạm hard constraint hoặc hết budget.
- Contract target: RoutingConstraintProfile · Fixture: F-CAD-ROUTING.

## R2-EXT-03 — Sinh Family từ template

**Gate E1 · Owner REV · OPTIONAL_EXTENSION**. GenerationPlan version/approval/output dest, typed domains, connectors QA, không sửa template gốc.

- Đạt khi: Nếu được chọn: kiểm biên/giữa và publish revision riêng.
- Ca lỗi bắt buộc: Không chạy script tùy ý hoặc tự publish/load RFA mới.
- Contract target: FamilyGenerationPlan · Fixture: F-RVT-FAMILYGEN.

## R2-DESKTOP-01 — Electron baseline và ba PoC

**Gate P0 · Owner TL+FE+REV · DESKTOP_BACKEND_REVIT**. Khóa Electron Windows x64 và PoC PDF pin, worksheet paste, IPC→agent→Revit read trên exact hardware/lane trước P1.

- Đạt khi: Ba báo cáo có actual latency/RAM/CPU, fixture hash và target correctness; budget được ký, stack Electron không bị đổi ngầm.
- Ca lỗi bắt buộc: Thiếu live evidence, sai target hoặc vượt budget chưa được giải quyết thì P0 BLOCKED; mock không thay Revit evidence.
- Contract target: DesktopReadiness · Fixture: F-DESKTOP-POC.

## R2-DESKTOP-02 — Bridge và native auth

**Gate P1 · Owner FE+REV · DESKTOP_BACKEND_REVIT**. Renderer sandbox/no Node/no tokens; main validate sender/frame/session/DTO/capability; OIDC system browser PKCE; named pipe peer validation; device enrollment và credential agent theo chương22 (DEC2-20).

- Đạt khi: Method hợp lệ trả đúng request/session; token chỉ main/vault, agent nhận credential đúng audience; subframe không có native quyền.
- Ca lỗi bắt buộc: Unknown method, sai origin/session, malformed/oversize frame hoặc callback sai state bị từ chối trước side effect.
- Contract target: DesktopBridgeV1 · Fixture: F-DESKTOP-IPC.

## R2-DESKTOP-03 — Viewer và bảng dữ liệu Electron

**Gate P3 · Owner FE · DESKTOP_BACKEND_REVIT**. PDF.js + annotation theo revision/page/crop/rotation; virtualized tables và bounded page size; không cấp bridge cho HTML/PDF content.

- Đạt khi: Pin đúng sau zoom/rotate/DPI/reload; QTO cùng scope/totals với server; keyboard/IME hoạt động.
- Ca lỗi bắt buộc: PDF/HTML script không gọi native; đổi revision giữ historical source; bảng không tự tải tất cả dữ liệu để render.
- Contract target: DesktopViewerState · Fixture: F-DESKTOP-VIEWER.

## R2-DESKTOP-04 — Phát hành Electron phối hợp agent/add-in

**Gate P7 · Owner OPS+FE+REV · DESKTOP_BACKEND_REVIT**. Signed manifest pin desktop/Electron/agent/adapter/DB; stage-verify-switch; không overwrite DLL đang dùng; rollback tương thích schema; Electron fuses và pin public key của feed/manifest.

- Đạt khi: Máy sạch cài/chạy không Node/Python dev; update hợp lệ chỉ switch ở checkpoint và đúng adapterBuildHash.
- Ca lỗi bắt buộc: Sai chữ ký/hash, mixed build, DLL lock hoặc DB incompatible ngăn activation; không kill Revit.
- Contract target: DesktopReleaseManifest · Fixture: F-DESKTOP-RELEASE.

## R2-DESKTOP-05 — Shared React và platform ports

**Gate P1 · Owner FE · DESKTOP_BACKEND_REVIT**. React/Vite feature packages không import electron/next/*; native/backend behavior qua typed platform ports; web implementation hoãn W1.

- Đạt khi: Cùng component issues/viewer chạy với fake ports trong browser test và desktop ports trong Electron; result/error DTO như nhau.
- Ca lỗi bắt buộc: Import native API trực tiếp vào shared package bị dependency check chặn; browser adapter không giả có Revit.
- Contract target: PlatformPorts · Fixture: F-DESKTOP-PORTS.

## R2-DESKTOP-06 — Lifecycle, draft và durable local jobs

**Gate P1 · Owner REV+FE · DESKTOP_BACKEND_REVIT**. Agent sole writer SQLite; renderer/main crash không xóa journal; pending mutation hỏi status cùng ID; logout chặn job mới nhưng không cắt commit.

- Đạt khi: Khôi phục draft đã ACK và job trạng thái đúng sau renderer/main restart; listener không trùng và stale session bị loại.
- Ca lỗi bắt buộc: Draft chưa ACK không báo saved; lost ACK không sinh mutation mới; app quit không tự kill Revit/transaction.
- Contract target: DesktopLifecycle · Fixture: F-DESKTOP-LIFECYCLE.

## R2-BACKEND-01 — FastAPI foundation và contract parity

**Gate P1 · Owner BE · DESKTOP_BACKEND_REVIT**. Dựng Python/FastAPI modular monolith, migrations và generated clients; giữ schema /v2, wire2.1; không triển khai Next.js hoặc local Python server mỗi máy.

- Đạt khi: Dev/integration API validate cùng DTO fixtures TS/Python/C#, DB migration repeat safe; domain test không cần Revit.
- Ca lỗi bắt buộc: Unknown fields/enums, invalid tenant hoặc schema breaking bị reject trước mutation; no implicit schema regeneration.
- Contract target: PythonApiFoundation · Fixture: F-BACKEND-CONTRACT.

## R2-BACKEND-02 — Python durable jobs và outbox

**Gate P2 · Owner BE+DATA · DESKTOP_BACKEND_REVIT**. API commit job+outbox trước202; worker lease/heartbeat/fencing; retry bounded; stale worker không publish; Revit unknown effect phải reconcile.

- Đạt khi: Kill worker ở checkpoint khôi phục job có một authoritative result; duplicate outbox dedup; UI đóng không làm mất job.
- Ca lỗi bắt buộc: Stale fencing token, expired ACL hoặc unknown Revit commit không được publish/replay side effect.
- Contract target: WorkerLease · Fixture: F-BACKEND-LEASE.

## R2-BACKEND-03 — Canonical Python calculation

**Gate P5 · Owner DATA+SME · DESKTOP_BACKEND_REVIT**. Calculation engine Python thuần, immutable inputs/method/basis/units; TS/C# chỉ DTO/validation; chính thức chạy Python job worker.

- Đạt khi: 20golden+10edge độc lập mỗi method cho kết quả trong tolerance SME; output hash/version và report cùng run.
- Ca lỗi bắt buộc: Thay method/rounding/basis hoặc stale input phải invalidate; không lấy số LLM/preview UI làm approved output.
- Contract target: PythonCalculationRun · Fixture: F-BACKEND-CALC.

## R2-WEB-01 — Next.js workspace sau desktop

**Gate W1 · Owner FE+BE · DEFERRED_WEB**. W1 deferred: Next.js dùng shared React/features/API clients, routing/auth/BFF riêng; FastAPI giữ business authority; không phụ thuộc desktop native APIs.

- Đạt khi: Hai browser accounts xử lý issue qua API cũ; permissions/citations/ETag đúng; desktop tiếp tục tương thích.
- Ca lỗi bắt buộc: Không copy policy/calculation sang Next.js; server client bundle không chứa secrets, browser không gọi electron bridge.
- Contract target: WebPlatformAdapter · Fixture: F-WEB-PARITY.

## R2-WEB-02 — Paired-device relay cho web

**Gate W1 · Owner BE+REV · DEFERRED_WEB**. W1 deferred: agent mở outbound auth channel; command pin user/device/project/session/expiry và permission; browser không arbitrary localhost.

- Đạt khi: Owner browser chọn đúng paired device, focus/capture đúng session có ACK; device offline hiển thị unavailable.
- Ca lỗi bắt buộc: Revoke/wrong-device/session/stale/expired hoặc user khác không dispatch; duplicate command không replay unknown mutation.
- Contract target: DeviceRelayCommand · Fixture: F-WEB-RELAY.

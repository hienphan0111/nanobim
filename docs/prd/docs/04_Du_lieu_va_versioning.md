> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 04 — Mô hình dữ liệu và versioning

![Các quan hệ dữ liệu chính](../diagrams/02-data-model.svg)

## Quy ước

UUID cho identity bất biến; code/name chỉ để hiển thị. Mọi shared entity có tenantId; project-owned entity có projectId và FK kiểm cùng phạm vi. Timestamp UTC ISO-8601, deadline date-only, timezone project riêng. Numeric values lưu theo canonical unit; display locale không tác động số. `null` là unknown, khác 0. Giá trị typed có quantityKind, unit, origin và reviewStatus độc lập: approve giá trị INFERRED vẫn giữ origin INFERRED.

## Entity dictionary

| Aggregate / entity | Trường trọng yếu | Constraint / lifecycle |
|---|---|---|
| Tenant, User, Membership | id, subject, role/capabilities, validity, revokedAt | Unique issuer+subject; membership scoped; revoke có hiệu lực ở boundary |
| Project | id, code, name, ownerId, mode, phase, timezone, revision, archivedAt | Unique tenant+normalized code; owner active member; archive không cascade delete |
| ProjectConfigVersion | id, projectId, sequence, overrides, effectiveHash, state | APPROVED bất biến; defaults provenance rõ |
| ProjectBasisVersion | id, sourceRevisionIds, assumptions, methodRefs, effectiveDate, approvals | Source active ≠ basis approved; change creates version |
| ModelBinding | id, projectId, stableDocumentKey, identityKind, lineageId, registrationState | Unique active binding theo project+identity; cross-project binding cần policy explicit |
| DocumentSession | id, bindingId?, deviceId, processId, openedAt, epoch, active | Epoch monotonic trong session, không so epoch giữa phiên |
| ModelSnapshot | id, sessionId, epochStart/end, scopeHash, fields, completeness, coverage | Immutable; COMPLETE chỉ khi epoch consistent và mọi phần required được đọc |
| ElementOccurrence | snapshotId, documentKey, linkInstancePath, uniqueId, parameters | Linked occurrence phân biệt từng instance; ElementId chỉ display/session-local |
| SourceAsset | id, kind, owner, originalName, rightsStatus | Kind PDF/RFA/CAD/video/workbook/image/report/external-link |
| SourceRevision | id, assetId, number, sha256?, size, objectRef?, externalUrl?, supersedes | File hash bắt buộc; external-only hash null, nội dung chưa xác minh |
| ProjectReference | id, sourceRevisionId, category, discipline, status, effectiveDate, notes, owner | Áp dụng theo project, có approval và history; không đồng nhất KnowledgeSource |
| DesignDocument / DocumentRevision | id, code, type; revisionId, sourceRevisionId, pageManifest, owner, calcRunId? | Page count lấy parser/report manifest; exact revision refs |
| PageAnchor | revisionId, pageIndex, pageBox, rotation, bbox/point, coordinateSpace | PageIndex 1-based tại API; normalized top-left trên unrotated crop box |
| Viewpoint | id, sourceKind, imageAssetRevisionId, capturedAt, target?, targetHash | Target bound/captured cùng snapshot; upload-only target null |
| ReviewRun / Finding | id, kind, snapshot/source refs, ruleset, state, coverage; ruleId/version/entity/evidence | Finding immutable; rule pass/NA/NE tách fail |
| Issue | id, sourceRef, findingRef?, title, description, status, severity, assignee, creator, dueDate, revision | Source ban đầu immutable; attach additional references có event; source migration explicit |
| IssueResolution / Comment | issueId, author, note, evidenceRefs, repairRevision, createdAt | Append-only; chỉnh sửa comment theo policy có edit history |
| Notification / OutboxEvent | recipientId, issueId, eventId, deliveryKey, readAt | Unique event+recipient+channel; outbox cùng DB transaction nghiệp vụ |
| WorksheetDraft / CalculationRun | project/topic, draftRevision; method/basis/input hash/output/units | Draft mutable có ETag; Run immutable; freshness computed from dependencies |
| EquipmentCatalogRevision | revisionId, rows, attributes/units, source/rights | Hard constraint filtering trước ranking |
| KnowledgeSource / Chunk / Citation | sourceRevision, ingestionState, publicationState; chunk text/anchors/ACL | Citation resolve kiểm ACL hiện tại, exact revision và origin |
| ToolVersion / ProjectToolBinding | id, semver, contentHash, input/output schemas, capability, risk; pinnedVersion | Publish/enable/readiness độc lập; tool implementations reviewed |
| SkillVersion / RegressionRun | state, contentHash, steps, exact deps, testHash, report, approvals | Workflow finite DAG; published immutable |
| ChatSession / Message / Proposal | ownerId, workspaceKey, contextSnapshot, message; proposedDiff/baseHash | Private mặc định; share explicit; proposal không là approval |
| CADCandidate / TransformVersion / SourceMapping | source handles, location, confidence, missing, familyRef; control points/residual | Candidate→element mapping nhiều-nhiều; manual corrections retained |
| FamilyRevision / FamilyType | file hash, target lane, category/host/connectors, types, QA | Type thuộc revision; tên type không là ID toàn hệ thống |
| QtoRun / QtoRow / Membership | snapshot/profile/scope, raw/rounded quantity, units, occurrence refs | Không gộp unit khác; drill-down membership immutable |
| ChangeSet / Approval / OperationReceipt | operationId, planHash, targets, limits; approval actor/hash/expiry; receipt | Một model/session/epoch và effective policy; no arbitrary payload apply |
| Artifact / AuditEvent / Job | hash/type/provenance/status; actor/action/outcome/correlation; state/progress | Audit append-only; Job restart/reconcile, artifacts ACL theo source |

## Uniqueness, concurrency và indexes

ETag phản ánh integer revision hoặc content hash. PATCH/transition dùng `If-Match`; missing=428, mismatch=409 có current revision và hướng dẫn reload/diff. Create mutation dùng Idempotency-Key scoped tenant+actor+operation; cùng key khác request hash trả 409. Một issue number chỉ unique project; internal issueId global UUID.

Indexes tối thiểu: membership(tenant,user,project); issue(project,status,assignee,dueDate,updatedAt); document(project,code,revision); notification(user,readAt,createdAt); job(project,state,createdAt); source(asset,revision); audit(project,occurredAt,entityId). Pagination keyset stable bằng (createdAt,id), không dùng offset cho stream biến động. Shared DB migrations kiểm FK cùng tenant/project; object keys không chứa dữ liệu nhạy cảm dễ đoán.

## File pipeline và lưu trữ

Upload intent → signed upload scoped → checksum/finalize → QUARANTINED → scan/parse → READY hoặc REJECTED. Không expose object để đọc trước READY. Server validates extension + MIME sniff + limits; không execute macro. Download cấp sau kiểm quyền và revision, URL có TTL đề xuất 5 phút. External URL mở bằng scheme allowlist và `noopener`; ingestion URL chạy qua SSRF protection, không tự tải vì user chỉ đăng ký link.

UI prototype giới hạn 1 MB/tệp và 2 MB tổng vì localStorage. Production **không** giữ giới hạn đó như thiết kế nghiệp vụ: đề xuất 100 MB tài liệu, 500 MB CAD, 1 GB video, 10 MB ảnh; các giá trị là policy dự kiến phải benchmark/quota/rights approval tại DEC2-06. RFA/RVT không upload tự động; metadata/snapshot đủ cho phần lớn workflow.

## Stale và lineage

Dependencies giữ exact IDs+hashes: source→basis→calculation→report/patch; family/transform→candidate→placement; snapshot/rule→run→finding. Change làm downstream STALE, không sửa lịch sử. Published artifact yêu cầu all critical deps fresh. Deleted/revoked source vẫn giữ metadata audit nhưng không cho mở bytes nếu hết quyền.

Saved model identity dùng resolver theo source kind (cloud/central/standalone) đã được PoC; session UUID không thay persistent identity. Nếu cần ghi UUID của app vào model, đó là metadata ChangeSet có approval, không side effect của “Kiểm tra kết nối”. Save As/copy tạo collision/lineage review; không tự liên kết bằng tên giống nhau.

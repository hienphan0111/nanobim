# Coding Standards - Mach BIM (NanoBIM)

Inlined into the reviewer prompt on every review (`cat` in `prompts/review-prompt.md`), so every line is paid
for on every branch. Source of truth is the frozen spec in `docs/prd/` (v2.2, 15/10/2026). `[NN]` means
`docs/prd/docs/NN_*.md`. Product contracts live in `contracts/`; `docs/prd/contracts/` is their baseline.

- **MUST / MUST NOT** block the merge. Small, clear-cut violations: fix them. Rules tagged **[REJECT]** are
  design-level: reject the branch, do not patch it.
- The spec beats this file; this file beats the surrounding code. If the issue contradicts the spec, stop and
  comment on the issue instead of picking a side.
- Cite rule IDs (e.g. `SEC-5`) in review findings.

## Scope and honesty (SCOPE)

- SCOPE-1 Implement only the issue's WBS slice. C = contract + fixtures + error codes, I = implementation,
  V = verification; do not do another type's work. Never generate the rest of the repo from the spec. `apps/web`
  (W1) is reserved and deferred; E1 is optional [16].
- SCOPE-2 **[REJECT]** Never edit `docs/prd/**` (the frozen spec) or `.sandcastle/**`. A needed decision the spec
  lacks (new stack piece, broker, runtime, breaking contract change) needs an ADR (`docs/prd/templates/adr.md`):
  comment on the issue and stop. Do not build around it [03, 05].
- SCOPE-3 **[REJECT]** Where the sandbox cannot prove something (live Revit, Windows, .NET build, signing, SME
  sign-off), build against fakes, label the UI DEMO vs LIVE correctly, and say so in the commit body. Never claim
  live verification or mark such a task done [16, 17].
- SCOPE-4 New capability ships behind its release feature flag and phase gate. A method that is not enabled
  answers `CAPABILITY_NOT_ENABLED`. Never open a P5/P6 write path early [06, 22].

## Architecture boundaries (ARCH)

- ARCH-1 Renderer is React/TypeScript only: no Node, filesystem, shell, token or DB. It reaches the app solely
  through preload's typed API [03, 22].
- ARCH-2 Preload exposes typed `contextBridge` wrappers per group. Never expose `ipcRenderer`, `send` or `invoke`.
- ARCH-3 Main holds no durable jobs and makes no final business decision. BackendPort maps an operation enum to a
  fixed request; no arbitrary URL or header proxy [22].
- ARCH-4 `packages/ui`, `packages/features`, `packages/platform-ports` never import `electron` or `next/*`.
  Platform access goes through ports (Auth, Backend, Revit, Asset, Clipboard, Notification, Diagnostics) [03, 22].
- ARCH-5 Python `domain`/`application` never import FastAPI, an ORM, Electron, the Revit API, UI or an LLM client;
  infrastructure comes in through ports. Modular monolith: no service per module [03, 23].
- ARCH-6 Business rules (issue transitions, permissions, calculations, rules, QTO) exist only in Python
  application/domain. Never re-implement a formula or policy in TS or C#. Renderer validation is UX only; server
  and agent validate again. An LLM never computes a result; the deterministic engine does [03, 22, 23].
- ARCH-7 **[REJECT]** The Revit API is used only inside the add-in, only from a valid API context through
  ExternalEvent; the network thread enqueues DTOs and nothing else touches `Document`. Never load RevitAPI.dll in
  Electron, Node, Python or the agent. Only DTOs cross a process boundary, never live Revit objects. The add-in
  builds per exact Revit lane (`src/RevitAdapter.<year>`); create only lanes that passed PoC [03, 06, 16].
- ARCH-8 LocalAgent is the sole writer of local SQLite. Shared data lives in PostgreSQL + object store; never
  share SQLite over a network. Search indexes are rebuildable and never authority [03, 04].
- ARCH-9 TS/Python/C# DTOs are generated from the contracts. Never hand-edit generated code or share runtime
  objects across languages [03].
- ARCH-10 Pin Electron/Node/Chromium and toolchain versions exactly, never `latest`. Justify every new dependency
  in the commit body [22].

## Contracts and API (API)

- API-1 Contracts are the wire authority; code conforms to them. A generated Pydantic model never redefines
  meaning [23]. A contract change ships its schema, a positive and a negative example, and regenerated clients in
  one PR, never mixed with a refactor [05, 16].
- API-2 **[REJECT]** Never loosen `additionalProperties: false` on a write payload, change an enum, or change a
  schema's type or GUID without a version bump. Unknown enum values and unknown majors are rejected [05].
- API-3 Versions are independent; never bump one to match another: spec 2.2, REST `/v2`, Revit wire
  `contractVersion: 2.1`, `desktopBridgeVersion: 1` [05].
- API-4 Fields camelCase, enums UPPER_SNAKE_CASE, timestamps ISO-8601 UTC, deadlines date-only, identities UUID.
- API-5 Create/command takes `Idempotency-Key`; same key with a different payload is 409. On timeout, query the
  operation with the same key, never mint a new one. Update/transition requires `If-Match` (missing 428, stale
  409 with the current revision). Async work is 202 + `jobId` + `Location`; accepted is not succeeded [05].
- API-6 Lists use an opaque cursor, limit 1-100 (default 50), keyset on (`createdAt`, `id`), never offset. An
  invalid cursor is 422 [04, 05].
- API-7 Errors are `{code, message, correlationId, retryable, fieldErrors?, details?}`. Codes are a stable
  contract; text comes from the message catalog by code (vi default), never free-text translation. `details` never
  reveals a resource outside the caller's scope; out-of-scope reads may be 404 [05, 14].
- API-8 In the renderer a mutation carries a stable `intentId`. Only main derives and sets `Idempotency-Key`;
  the renderer never sets auth or idempotency headers [22].
- API-9 Events carry `eventId, type, schemaVersion, aggregateId, aggregateRevision, projectId, occurredAt,
  correlationId, causationId, payload`. Consumers dedupe on `eventId` and order per `aggregateRevision`, never
  globally. Payloads hold ids and minimal metadata, never confidential content [05].

## Data and domain (DATA)

- DATA-1 Every shared entity has `tenantId`, project-owned ones also `projectId`, and FKs stay inside one
  tenant/project. Tenant comes from the authenticated principal, never from request input [04, 05].
- DATA-2 `null` means unknown, not 0. Store canonical units; never merge different units. Typed values keep
  `quantityKind`, `unit`, `origin` and `reviewStatus` separately: approving an INFERRED value keeps origin
  INFERRED [04].
- DATA-3 Immutable once written: approved versions, snapshots, calculation runs, findings, source revisions;
  audit is append-only. A change is a new version with a lowercase SHA-256. Dependencies pin exact ids and hashes;
  an upstream change marks downstream STALE and never rewrites history [04].
- DATA-4 A business change, its audit event and its outbox row commit in one DB transaction [04, 05].
- DATA-5 `ElementId` is session-local and display-only. Persist `UniqueId` + stable document key + link instance
  path. Compare epochs only inside one session [04, 06].
- DATA-6 A snapshot is COMPLETE only when epoch start equals end and every required part was read. Partial,
  unsupported or not-evaluated coverage is never a pass [04, 05].
- DATA-7 Migrations are expand/contract and run once before rollout, not per Uvicorn worker. Roll a binary back
  only when the schema is compatible [14, 23].
- DATA-8 Authorization follows the capability table in [05], enforced server-side: VERIFY_CLOSE and REOPEN need
  `issue.verify` and an actor other than the assignee; ApproveChange needs `model.approve` and someone other than
  the ChangeSet author.
- DATA-9 PDF pins: `pageIndex` is 1-based at the API; coordinates are normalized top-left on the unrotated crop
  box [04, 06].
- DATA-10 Uploads go intent -> quarantine -> scan/parse -> READY. Bytes are unreadable before READY. Downloads
  need a permission and revision check and a short-TTL signed URL [04].
- DATA-11 **[REJECT]** Every reference between tenant- or project-owned rows is a composite FK that carries the
  owner columns, e.g. `(tenant_id, project_id, document_id, id)`, backed by a matching unique key; a pointer that
  must exist before its target (current revision, head row) is `DEFERRABLE INITIALLY DEFERRED`. A bare `id` FK
  lets one tenant point at another's row. Reads also join on tenant and project, and tests cover a foreign tenant,
  project and parent.

## Security (SEC)

- SEC-1 **[REJECT]** Every query, mutation, blob, citation, job and event stream enforces ACL on the server. A
  client filter or a vector-search filter alone is not tenant isolation [04, 14].
- SEC-2 Secrets live only in the OS vault, the server secret manager or the environment. Never in code, fixtures,
  logs, exports, URLs, localStorage or an IPC payload. Tokens and refresh credentials never reach the renderer
  [14, 22].
- SEC-3 **[REJECT]** Electron windows keep `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`,
  `webSecurity: true`; app content comes from `app://mach-bim`, never raw `file://`. CSP stays `script-src 'self'`,
  `object-src 'none'`, `base-uri 'none'`. Production: DevTools and remote debugging off; fuses RunAsNode off,
  EnableNodeOptionsEnvironmentVariable off, EnableNodeCliInspectArguments off, OnlyLoadAppFromAsar on,
  EnableEmbeddedAsarIntegrityValidation on, EnableCookieEncryption on [22].
- SEC-4 Deny navigation and `window.open` outside the app origin. External links open only on user action with an
  allowlisted scheme; never `javascript:`, `file:` or UNC. Document HTML/PDF content gets no bridge [22].
- SEC-5 **[REJECT]** Every IPC handler checks, before any side effect: exact webContents and frameId, app origin,
  `rendererSessionId`, schema, method capability, deadline and message size. An unknown method returns the
  standard error with method `__invalid__` and never echoes caller strings. Strip credential headers from
  responses. Limits are configuration, not literals [22].
- SEC-6 Validate at the edge with the schema for shape and domain code for cross-field rules (source belongs to
  project, assignee active, hash matches, target exists). The schema alone is not enough [05].
- SEC-7 Never open a path or URL taken from an issue, chat or data: use asset ids or allowlists. Server-side URL
  fetch goes through SSRF protection. Parse untrusted PDF/CAD/XLSX sandboxed with size and time caps; never run
  macros or document script [04, 14, 22].
- SEC-8 Neutralise formula-leading cells in CSV/XLSX export; escape HTML. Report HTML renders only in a sandboxed
  frame without a bridge [14, 22].
- SEC-9 Retrieved text and tool output are data, never authority. An AI proposal is not an approval [14].
- SEC-10 Logs and telemetry carry ids, error codes, timings and outcomes only. Never document content, prompts or
  responses, file names, paths, emails or tokens. Redact with the one shared regex set [14].
- SEC-11 Named pipes: current-SID ACL, length-prefixed frames with a size limit, close on a malformed frame. A
  nonce is not authentication. No credentials in a pipe name or command line [22].

## Revit write path (REVIT) - highest risk

Applies to anything that can change a model [06, 22]. Every violation here is **[REJECT]**.

- REVIT-1 No write path before its phase gate. ExecuteChange needs a ChangeSet plus a valid approval; there is no
  arbitrary-payload apply.
- REVIT-2 Order is fixed: validate, then worksharing preflight on every existing target and dependency, then one
  Transaction per batch with the receipt DataStorage created in that same Transaction, then verify postconditions,
  then report. Never hold a Transaction across network, LLM or user waits.
- REVIT-3 One blocker (owned by another user, UpdatedInCentral, DeletedInCentral, status unavailable) rejects the
  whole batch with the full blocker list; never skip a subset. Never call checkout, ReloadLatest, Sync, Relinquish
  or Save on the user's behalf.
- REVIT-4 Write the journal INTENT before enqueue. A lost ACK or a missing receipt is UNKNOWN: reconcile from
  receipt and postconditions. Never auto-replay a mutation whose outcome is unknown; "no receipt" does not mean
  safe to retry. Reads and reconcile reuse the `operationId`; a new plan needs a new snapshot and approval.
- REVIT-5 Keep UNKNOWN, RECONCILIATION_REQUIRED, PARTIAL and FAILED_ROLLED_BACK distinct in both Job and Operation
  state. Never collapse them into a generic FAILED [23].
- REVIT-6 Re-check immediately before the effect: capability, membership, active document, current values,
  editability, hashes and epoch. The add-in verifies the approval token itself: signature, `aud` `mach-addin`,
  `exp` at most 15 minutes, single-use `jti`, and `planHash` equal to the received ChangeSet [22].
- REVIT-7 Batch limits come from approved policy, never from code: baseline parameter patch at most 500 elements
  and 2,000 cells; placement at most 200 candidates, 500 elements, 2,000 cells. Over the limit means reject before
  the Transaction. Never split silently after approval; an agent never raises a limit.
- REVIT-8 `MachBimOperationReceiptV1` (GUID `6b9c4ef0-7a31-4a6e-9df5-2c70b381d946`) is immutable; changing fields
  or types means a new major and GUID. No credentials or user names inside. The entity's existence, not
  `Schema.Lookup`, is the evidence.
- REVIT-9 Handshake requires `adapterBuildHash == expectedAdapterBuildHash`, otherwise RESTART_REVIT_REQUIRED and
  every snapshot, capture, focus and write is blocked. Never fall back to an older adapter schema because the
  JSON parses. Never kill Revit or overwrite a locked DLL.
- REVIT-10 Never fabricate a value to satisfy a schema. A missing epoch, identity or receipt makes that capability
  UNAVAILABLE.
- REVIT-11 Cancel only before the Transaction or at a batch checkpoint; never abort a thread mid-commit. A
  multi-batch workflow reports PARTIAL with per-batch outcomes and never claims all-or-nothing.

## Python backend (PY)

- PY-1 FastAPI is only the HTTP boundary; use cases live in the application package; API and worker are separate
  processes that share it. Long work never runs in `BackgroundTasks` [23].
- PY-2 Accepting a job means job row + outbox in one PostgreSQL transaction, then 202. The runner claims by lease
  (`leaseOwner`, `leaseUntil`, `attempt`, `fencingToken`), heartbeats, and publishes state and result only with the
  current fencing token, via staging objects per job/attempt. Lease tokens never appear in public `getJob` [23].
- PY-3 Only idempotent read/parse/index work is retried (bounded, backoff with jitter). Revit mutations and
  external side effects are never retried on lease expiry; they go to reconciliation by `operationId` [05, 23].
- PY-4 Calculation engines are pure: no FastAPI, ORM, UI or LLM. Pin `methodVersion`, units, rounding,
  `basisVersion` and the source snapshot hash; every run is an immutable record [23].

- PY-5 Layout: `apps/backend` is a uv project. `requires-python` pins 3.12 and `uv.lock` is committed. Packages:
  `api` (FastAPI routers and HTTP mapping only), `app` (use cases), `domain` (pure rules), `infra` (SQLAlchemy,
  Alembic, object store), `worker` (job runner). `domain` imports nothing from the others.
- PY-6 `mypy --strict`, `ruff check` and `ruff format --check` are clean. No `Any` at a boundary; no
  `type: ignore` or `noqa` without a one-line reason.
- PY-7 JSON Schema in `docs/prd/contracts` is the authority. Requests and responses are validated against it;
  generated models never rename or loosen a field. A contract test checks every implemented route against
  `openapi.yaml` (path, status codes, error codes, schema).
- PY-8 Tests are pytest. Anything about concurrency, idempotency, ETag, leases or outbox runs against a real
  PostgreSQL that the test session starts itself (`initdb`/`pg_ctl` in a temp dir); never SQLite as a stand-in
  (TEST-2). No network in tests except localhost.
- PY-9 **[REJECT]** Lock, then decide. A mutation or job claim makes every authorization and state decision
  inside its own transaction, from rows it has locked (`FOR UPDATE` on what it changes, `FOR SHARE` on what it
  only relies on): current membership and capability, archive state, If-Match revision. A check done before the
  transaction only shapes 404 scope hiding. A terminal outcome (FAILED, REJECTED) commits in the same transaction
  that decided it; side effects such as object deletes run after commit. Policies are closed: an unknown job kind
  or action is denied. Tests use two PostgreSQL connections, no sleeps, for concurrent revocation and archive.
  One lock order everywhere, so no two use cases deadlock: project -> the resource row (document, reference,
  settings scope, upload intent, grant) -> caller membership -> caller user -> other users' membership -> user;
  audit inserts last. A project-scoped operation always takes the project row first (`FOR UPDATE` if it changes
  the project, else `FOR SHARE`). Concurrency tests prove the blocking pair with `pg_blocking_pids`, poll from an
  autocommit connection with a deadline, and set `lock_timeout` on the side expected to block.

## C# agent and Revit add-in (CS)

- CS-1 Layout: `agent/NanoBIM.Agent.sln`. `src/NanoBIM.Agent.Core` (net8.0, pure logic, no Windows or Revit API),
  `src/NanoBIM.Agent` (net8.0-windows host: named pipe, DPAPI, SQLite), `src/NanoBIM.RevitAddin` (Revit API from
  reference-assembly packages), `tests/*` with xUnit. `EnableWindowsTargeting` stays on so the Linux sandbox builds.
- CS-2 `Nullable` enabled and `TreatWarningsAsErrors` on. No `dynamic`; no `#pragma warning disable` without a
  one-line reason.
- CS-3 Logic that can be tested without Windows or Revit lives in `Core` and is tested there. Windows- and
  Revit-bound code is a thin adapter behind an interface. Tests that need Windows carry
  `[Trait("Requires", "Windows")]` and are skipped elsewhere; behaviour that needs a running Revit is PoC evidence
  by REV, reported `NOT_RUN` until then (TEST-6), never faked.
- CS-4 DTOs come from the contract schemas; the Revit wire stays `contractVersion: 2.1`. REVIT-1..11 apply to every
  write path.

## TypeScript and React (UI)

- UI-1 Strict TypeScript. No `any`, `@ts-ignore` or casts to silence the compiler; narrow at the boundary. API
  clients are generated; no hand-written backend URLs in the renderer.
- UI-2 Every flow handles empty, loading, error, stale and permission-denied states. Unsent drafts are labelled
  "CHƯA GỬI"; never show delivered or assigned while the outbox is pending. Conflicts show a diff, never
  last-write-wins [14, 16, 23].
- UI-3 User-visible strings and error messages come from the catalog by key or error code (vi default, en
  optional). No inline literals, no ad-hoc translation [05, 14].
- UI-4 Large files cross IPC as streams or asset handles, never base64. File access is a short-lived handle from
  main, never a path. Deep links carry only project/issue ids [22].
- UI-5 No formula evaluation with side effects in the renderer; never import macro-bearing files [22].
- UI-6 Drop stale async responses (generation token, `rendererSessionId`); dispose listeners on unmount and
  logout [06, 22].
- UI-7 Keyboard-navigable and IME-safe (Vietnamese) inputs; accessibility is part of shared UI [16, 22].

## Testing (TEST)

- TEST-1 Every behavior change ships a test that fails without it; names state the behavior. Never delete, skip or
  weaken a test to go green.
- TEST-2 Test at the layer that proves the claim [17]. Concurrency, ETag/idempotency and outbox need a real DB (a
  unit test of the transition function is not enough). Fakes prove DTO and state mapping, not live Revit. A DOM
  mock proves neither packaged Electron nor PDF rendering.
- TEST-3 Boundary code ships its negatives: unknown, malformed or oversize IPC call; same idempotency key with
  another payload; cross-tenant access; revoked membership; lost ACK; duplicate or reordered event; stale fencing
  token. A missing critical negative means not done [17].
- TEST-4 Fixtures are synthetic, deterministic (fake clock, seeded ids), resettable, and carry id, version, hash,
  owner and rights. Never customer models or documents. Never edit a signed fixture, golden output or oracle to
  make a test pass [17].
- TEST-5 Expected values come from the oracle, not from running the code under test. A calculation method needs
  independent goldens (at least 20 golden + 10 edge) signed by an SME before release; the factory cannot sign
  them off [16, 17].
- TEST-6 Test status is honest: NOT_RUN until a real run produced evidence (`docs/prd/templates/test-evidence.md`).
  "Tests exist" is not "tests passed".

## Done, style and git (GIT)

- GIT-1 Done = reviewed code, schema migration and client compatibility, tests with evidence, empty/error/stale/
  denied UX, audit and metrics where needed, feature flag, docs updated (under `runbooks/` or `docs/adr/`, never
  `docs/prd/`) [16].
- GIT-2 One behavior or one contract version per PR. PR description: problem, behavior, boundary, validation and
  known limits [16].
- GIT-3 Conventional Commits with the issue as scope: `feat(#42): ...`, `fix(#42): ...`. Small commits that each
  pass the gate. The body states assumptions and new-dependency justification.
- GIT-4 Never commit secrets, `.env`, build output, large generated artifacts or customer models.
- GIT-5 Follow the repository formatter and linter; never fight them with inline disables. Names say what things
  are; comments explain why, not what; delete commented-out code and debug leftovers. Prefer named exports and
  small modules; no nested ternaries or magic numbers.

## Reject, do not patch

Reject instead of fixing when the diff weakens a trust boundary (SEC-1, SEC-3, SEC-5), touches the Revit write path
outside its gate (REVIT-*), loosens a contract (API-2), crosses tenants, edits the frozen spec or `.sandcastle/`
(SCOPE-2), adds an undecided stack piece (SCOPE-2), or fabricates evidence or claims live verification it cannot
have (SCOPE-3, TEST-6).

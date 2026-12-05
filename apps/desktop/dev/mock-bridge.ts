import type { BridgeMethod, BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { validate } from "@mach-bim/contracts/browser";
import { evaluateRuleset } from "@mach-bim/check-core";
import type { RuleRow } from "@mach-bim/check-core";
import { createBridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeApi, BridgeCallOptions, BridgeResponse, BridgeTransport, EventApi } from "@mach-bim/desktop-preload";
import rulesetBaseline from "../../../docs/prd/contracts/examples/ruleset-version.baseline.json";
import { BASELINE_RULESET } from "../src/renderer/pages/model-rules-baseline.js";
import { CONFIG_DEFAULTS, createFixtures, MOCK_PNG_BASE64, MOCK_PNG_SHA256, MOCK_REVIT, PDF_DOCUMENT_KINDS, mockEffectiveHash, resolveConfig, MOCK_SESSION_ID, MOCK_SETTINGS_SCOPE_IDS, MOCK_USER_ID, MOCK_USERS } from "./fixtures.js";
import { ISSUE_SEVERITIES } from "./fixtures.js";
import { countIssues, isCalendarDate, matchesIssueQuery, matchesSharedFilters, validateIssueQuery } from "./issue-queries.js";
import type { IssueViewer } from "./issue-queries.js";
import type { Fixtures, MockUser, MockMemberRecord, MockConfigValue, MockBasisVersion, MockConfigVersion, MockDocument, MockIssueRecord, MockModel, MockProjectRecord, MockReference } from "./fixtures.js";

export type MockBridge = Window["machBim"];

export type MockErrorStatus = 403 | 409 | 422 | 500;
export type MockErrorMethod =
  | "listProjects"
  | "listIssues"
  | "getNotifications"
  | "getIssue"
  | "readAudit"
  | "listFamilies"
  | "listDocuments"
  | "listDevices"
  | "assets.export";

export interface MockBridgeOptions {
  /** Simulated latency per call in milliseconds. */
  latencyMs?: number;
  /** Every list call (projects, issues, notifications, audit, families, documents, devices) fails with this status until the flag is removed. */
  errorStatus?: MockErrorStatus;
  /** Limits `errorStatus` to one list method. */
  errorMethod?: MockErrorMethod;
  /** Overrides static error options on each list call (used by the mock page's URL flags). */
  readErrorOptions?: () => Pick<MockBridgeOptions, "errorStatus" | "errorMethod">;
  /** When it returns true, finalizeUpload reports the new source as REJECTED instead of READY. */
  rejectUploads?: () => boolean;
  /** When it returns true at finalize, that upload's scan job ends FAILED (JOB_RETRY_EXHAUSTED) and its source REJECTED after `scanPolls` polls. */
  scanFails?: () => boolean;
  /** When it returns true, assets.exportIssues fails with 422 EXPORT_TOO_LARGE (details.limit 5000). */
  exportTooLarge?: () => boolean;
  /** When it returns true at startCheck, that check job ends FAILED (null results) after `scanPolls` polls. */
  checkFails?: () => boolean;
  /** When it returns true at startCheck, that check run reads nothing and ends PARTIAL (its findings are missing, not resolved). */
  checkPartial?: () => boolean;
  /** When it returns a code, desktop.publishSnapshot fails with it (SNAPSHOT_STALE is 409, VALIDATION_FAILED 422). */
  publishFails?: () => "SNAPSHOT_STALE" | "VALIDATION_FAILED" | undefined;
  /** Polls a scan job reports RUNNING before it SUCCEEDS or FAILS (default 3). */
  scanPolls?: number;
  /** Start in SIGNED_OUT instead of SIGNED_IN. */
  signedOut?: boolean;
  /** The signed-in mock user, read on every call: "A" (default), "B", "C" or "V". The mock page keeps it in `?mockUser=`. */
  readUser?: () => string | null | undefined;
  /** While it returns true, the next updateIssue changes the stored issue and answers 409 PRECONDITION_FAILED_STALE once. */
  readConflict?: () => boolean;
  /** Opens the image chooser for assets.pick with purpose ISSUE_EVIDENCE; resolves null when it is closed. Defaults to a hidden file input in the page. */
  pickImageFile?: () => Promise<File | null>;
  /** Serve evidence images as `blob:` URLs the dev page can paint. Off by default: the contract only allows the app:// transport. */
  blobImageUrls?: boolean;
  rendererSessionId?: string;
  randomUUID?: () => string;
  fixtures?: Fixtures;
}

export const DEFAULT_LATENCY_MS = 250;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const ERROR_BODIES: Readonly<Record<MockErrorStatus, { code: string; message: string; retryable: boolean }>> = {
  403: { code: "FORBIDDEN", message: "Access denied (mock).", retryable: false },
  409: { code: "EXPORT_IN_PROGRESS", message: "An export is already in progress (mock).", retryable: false },
  422: { code: "UNPROCESSABLE_ENTITY", message: "Cursor rejected (mock).", retryable: false },
  500: { code: "INTERNAL", message: "Internal error (mock).", retryable: true },
};

type AuthState = BridgeResult<"desktop.bootstrap">["authState"];
type Query = Record<string, string | number | boolean | undefined>;

/** Opaque cursor: base64 of the next offset. */
const encodeCursor = (offset: number): string => btoa(`o:${offset}`);

function decodeCursor(cursor: string | undefined): number | null {
  if (cursor === undefined) return 0;
  try {
    const match = /^o:(\d+)$/.exec(atob(cursor));
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function page<T>(rows: readonly T[], query: Query): { items: T[]; nextCursor: string | null } | null {
  const offset = decodeCursor(query["cursor"] as string | undefined);
  if (offset === null) return null;
  const requested = typeof query["limit"] === "number" ? query["limit"] : DEFAULT_LIMIT;
  const limit = Math.max(1, Math.min(MAX_LIMIT, requested));
  const items = rows.slice(offset, offset + limit);
  return { items, nextCursor: offset + limit < rows.length ? encodeCursor(offset + limit) : null };
}

const matchesText = (q: unknown, ...fields: string[]): boolean =>
  typeof q !== "string" || q === "" || fields.some((f) => f.toLowerCase().includes(q.toLowerCase()));

/** Keyset cursor: base64 of the id of the last row served. */
const encodeKeyCursor = (id: string): string => btoa(`k:${id}`);

function decodeKeyCursor(cursor: string | undefined): string | null | undefined {
  if (cursor === undefined) return undefined;
  try {
    const match = /^k:(.+)$/.exec(atob(cursor));
    return match ? match[1]! : null;
  } catch {
    return null;
  }
}

/** Pages rows ordered by a stable key: resumes after the row whose id the cursor names. */
function keysetPage<T>(
  rows: readonly T[],
  query: Query,
  key: (row: T) => string,
): { items: T[]; nextCursor: string | null } | null {
  const after = decodeKeyCursor(query["cursor"] as string | undefined);
  if (after === null) return null;
  let start = 0;
  if (after !== undefined) {
    const at = rows.findIndex((r) => key(r) === after);
    if (at < 0) return null;
    start = at + 1;
  }
  const requested = typeof query["limit"] === "number" ? query["limit"] : DEFAULT_LIMIT;
  const limit = Math.max(1, Math.min(MAX_LIMIT, requested));
  const items = rows.slice(start, start + limit);
  const last = items[items.length - 1];
  return { items, nextCursor: last && start + limit < rows.length ? encodeKeyCursor(key(last)) : null };
}

/** JSON object member order is irrelevant to mutation identity; array order is significant. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const members = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : 1)
      .map(([name, item]) => `${JSON.stringify(name)}:${canonicalJson(item)}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

type Shared = BridgeApi["shared"];
type Payload<N extends keyof Shared> = Parameters<Shared[N]>[0];

/** Answers every method the mock does not implement; built on the real api so its type cannot drift. */
function createFallbackApi(sessionId: string, randomUUID: () => string): BridgeApi {
  const transport: BridgeTransport = {
    invoke: (_channel, envelope) => {
      const { requestId, method } = envelope as { requestId: string; method: string };
      return Promise.resolve({
        bridgeVersion: 1,
        requestId,
        rendererSessionId: sessionId,
        method,
        ok: false,
        statusCode: 501,
        error: {
          code: "CAPABILITY_NOT_ENABLED",
          message: "This method is not available in mock mode.",
          correlationId: randomUUID(),
          retryable: false,
        },
      });
    },
  };
  return createBridgeApi(transport, { rendererSessionId: sessionId, randomUUID });
}

const MOCK_ROLE_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  VIEWER: ["project.read", "model.read"],
  ENGINEER: ["project.read", "member.write", "model.read"],
  REVIEWER: ["project.read", "member.write", "issue.manage", "issue.verify", "model.read"],
  PROJECT_MANAGER: ["project.read", "project.manage", "member.write", "issue.manage", "issue.verify", "model.read"],
};

type TransitionAction = BridgeResult<"shared.transitionIssue">["allowedActions"][number];
type IssueStatus = BridgeResult<"shared.getIssue">["status"];

/**
 * Copy of the transition table of apps/backend/src/nanobim_backend/domain/issues.py (TRANSITIONS and
 * authority_denial). The canonical one is Python, so it is copied, not shared: keep both in step.
 */
const TRANSITIONS: Readonly<Record<TransitionAction, { from: readonly IssueStatus[]; to: IssueStatus }>> = {
  TRIAGE: { from: ["OPEN"], to: "TRIAGED" },
  START: { from: ["TRIAGED", "REOPENED"], to: "IN_PROGRESS" },
  SUBMIT: { from: ["IN_PROGRESS"], to: "RESOLVED_PENDING_CHECK" },
  VERIFY_CLOSE: { from: ["RESOLVED_PENDING_CHECK"], to: "CLOSED" },
  REOPEN: { from: ["RESOLVED_PENDING_CHECK", "CLOSED"], to: "REOPENED" },
  REASSIGN: { from: ["OPEN", "TRIAGED", "IN_PROGRESS", "REOPENED", "RESOLVED_PENDING_CHECK"], to: "TRIAGED" },
};
const TRANSITION_ACTIONS = Object.keys(TRANSITIONS) as TransitionAction[];

/** Why the caller may not take `action` (403), or null. Mirrors domain/issues.py `authority_denial`. */
function authorityDenied(action: TransitionAction, capabilities: ReadonlySet<string>, callerIsAssignee: boolean): boolean {
  if (action === "START" || action === "SUBMIT") return !capabilities.has("member.write") || !callerIsAssignee;
  if (action === "VERIFY_CLOSE" || action === "REOPEN") return !capabilities.has("issue.verify") || callerIsAssignee;
  return !capabilities.has("issue.manage");
}

/** Mirrors domain/issues.py `allowed_actions`: legality and authority, no field validation. */
export function allowedActionsFor(status: IssueStatus, capabilities: ReadonlySet<string>, callerIsAssignee: boolean, projectArchived: boolean): TransitionAction[] {
  if (projectArchived) return [];
  return TRANSITION_ACTIONS.filter((a) => TRANSITIONS[a].from.includes(status) && !authorityDenied(a, capabilities, callerIsAssignee));
}

type ActivityEntry = BridgeResult<"shared.listIssueActivity">["items"][number];
type NotificationType = NonNullable<BridgeResult<"shared.getNotifications">["items"][number]["type"]>;
const MAX_EVIDENCE = 10;
/** The backend's MAX_COMMENT_ATTACHMENTS (app/issues.py): a comment carries more images than a transition or a create. */
const MAX_COMMENT_ATTACHMENTS = 20;
type IssueAttachments = BridgeResult<"shared.getIssue">["attachmentRevisionIds"];
/** The contract types the attachment list as a 0-10 tuple; evidenceProblem has already refused longer lists. */
const isAttachmentList = (ids: string[]): ids is IssueAttachments => ids.length <= MAX_EVIDENCE;
const ACTION_KIND = { TRIAGE: "TRIAGED", START: "STARTED", SUBMIT: "SUBMITTED", VERIFY_CLOSE: "CLOSED", REOPEN: "REOPENED", REASSIGN: "REASSIGNED" } as const;

/** The hidden file input behind assets.pick for issue evidence; resolves null when the dialog is closed. */
function pickImageFromPage(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg";
    input.hidden = true;
    const done = (file: File | null) => {
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => done(input.files?.[0] ?? null));
    input.addEventListener("cancel", () => done(null));
    document.body.append(input);
    input.click();
  });
}

export function createMockBridge(options: MockBridgeOptions = {}) {
  const latencyMs = options.latencyMs ?? DEFAULT_LATENCY_MS;
  const sessionId = options.rendererSessionId ?? MOCK_SESSION_ID;
  const randomUUID = options.randomUUID ?? (() => globalThis.crypto.randomUUID());
  const data = options.fixtures ?? createFixtures();
  let authState: AuthState = options.signedOut ? "SIGNED_OUT" : "SIGNED_IN";
  /** Set by signIn: the next bootstrap reports SIGNED_IN, mimicking the main process. */
  let signInPending = false;
  const notifications = data.notifications.map((n) => ({ ...n }));
  // Revocation belongs to this bridge instance, not the caller's reusable fixtures.
  let devices = data.devices.map((device) => ({ ...device }));
  /** Mutable copy: transitions and new issues must not leak into the shared fixtures. */
  const issuesByProject = new Map<string, MockIssueRecord[]>(
    [...data.issuesByProject].map(([id, records]) => [id, records.map((r) => ({ ...r, issue: { ...r.issue } }))]),
  );
  /** Mutable copies: createProject appends here without touching the shared fixtures. */
  const projects: MockProjectRecord[] = data.projects.map((r) => ({ ...r, project: { ...r.project } }));
  const documentsByProject = new Map<string, readonly MockDocument[]>(data.documentsByProject);
  const modelsByProject = new Map<string, readonly MockModel[]>(data.modelsByProject);
  /** Mutable copies: create, approve and archive change rows without touching the shared fixtures. */
  const referencesByProject = new Map<string, MockReference[]>(
    [...data.referencesByProject].map(([id, rows]) => [id, rows.map((r) => ({ ...r }))]),
  );
  /** Mock-private creator per reference id (not part of the served item); fixture rows have none. */
  const referenceCreators = new Map<string, string>();
  // References pin source revisions even after a document moves to its next revision.
  const referenceSourcesByProject = new Map(
    [...data.documentsByProject].map(([id, rows]) => [id, new Map(rows.map((r) => [r.sourceRevisionId.toLowerCase(), r.state]))]),
  );
  let createdReferenceCount = 0;
  let referenceApprovalCount = 0;
  const auditByProject = new Map(data.auditByProject);
  /** Mutable copies: create and approve change rows without touching the shared fixtures. */
  const basisByProject = new Map<string, MockBasisVersion[]>(
    [...data.basisByProject].map(([id, rows]) => [id, rows.map((r) => ({ ...r }))]),
  );
  let createdBasisCount = 0;
  let approvalCount = 0;
  /** Current config version per project; publish replaces the entry. */
  const configByProject = new Map<string, MockConfigVersion>(data.configByProject);
  let initialConfigCount = 0;
  let publishedConfigCount = 0;
  /** Roster and its revision per project; writes bump the revision, which drives the members ETag. */
  const membersByProject = new Map<string, { revision: number; rows: MockMemberRecord[] }>(
    [...data.membersByProject].map(([id, rows]) => [id, { revision: 1, rows: rows.map((r) => ({ ...r, member: { ...r.member, roles: [...r.member.roles] } })) }]),
  );
  let createdProjectCount = 0;
  let commentCount = 0;
  let activityCount = 0;
  let notificationCount = 0;
  /** projectId -> last issue number handed out; seeded from the highest seeded code. */
  const issueNumbers = new Map<string, number>(
    [...issuesByProject].map(([id, records]) => [id, Math.max(0, ...records.map((r) => Number(/^ISS-(\d+)$/.exec(r.issue.code)?.[1] ?? 0)))]),
  );
  let issueSeq = 0;
  /** issueId -> append-only timeline. A seeded issue gets its CREATED entry the first time its timeline is read. */
  const activityByIssue = new Map<string, ActivityEntry[]>();
  /** One-shot guard for `readConflict`: set once the 409 was served, cleared when the flag is off. */
  let conflictServed = false;
  const bridgeOptions = options;
  const currentUser = (): MockUser => MOCK_USERS.find((u) => u.key === options.readUser?.()) ?? MOCK_USERS[0]!;
  const userIsMember = (projectId: string, userId: string): boolean =>
    membersByProject.get(projectId)?.rows.some((r) => r.member.userId === userId && r.member.active) === true;
  /** Capabilities of a user in a project, from the roster roles; a non-member has none. */
  const capabilitiesOf = (projectId: string, userId: string): Set<string> => {
    const row = membersByProject.get(projectId)?.rows.find((r) => r.member.userId === userId && r.member.active);
    return new Set(row === undefined ? [] : row.member.roles.flatMap((role) => MOCK_ROLE_CAPABILITIES[role] ?? []));
  };
  const viewerOf = (projectId: string): IssueViewer => {
    const userId = currentUser().id;
    return { userId, canVerify: capabilitiesOf(projectId, userId).has("issue.verify") };
  };
  /** intentId -> first frame, with a fingerprint of the request it answered. */
  const intents = new Map<string, { fingerprint: string; frame: unknown }>();

  const delay = (): Promise<void> => (latencyMs > 0 ? new Promise((r) => setTimeout(r, latencyMs)) : Promise.resolve());

  const base = <M extends BridgeMethod>(method: M) => ({
    bridgeVersion: 1 as const,
    requestId: randomUUID(),
    rendererSessionId: sessionId,
    method,
  });
  const ok = <M extends BridgeMethod>(
    method: M,
    result: BridgeResult<M>,
    extra: { statusCode?: number; etag?: string } = {},
  ): BridgeResponse<M> => ({
    ...base(method),
    ok: true,
    statusCode: extra.statusCode ?? 200,
    result,
    ...(extra.etag !== undefined ? { etag: extra.etag } : {}),
  });
  const fail = <M extends BridgeMethod>(
    method: M,
    statusCode: number,
    code: string,
    message: string,
    retryable = false,
    details?: Record<string, unknown>,
    fieldErrors?: { path: string; code: string; message: string }[],
  ): BridgeResponse<M> => ({
    ...base(method),
    ok: false,
    statusCode,
    error: {
      code,
      message,
      correlationId: randomUUID(),
      retryable,
      ...(fieldErrors ? { fieldErrors } : {}),
      ...(details ? { details } : {}),
    },
  });

  const MOCK_AGENT_BUILD_HASH = "a".repeat(64);
  const bootstrapResult = (): BridgeResult<"desktop.bootstrap"> => ({
    bridgeVersion: 1,
    specVersion: "2.2",
    rendererSessionId: sessionId,
    authState,
    userId: authState === "SIGNED_IN" ? currentUser().id : null,
    agentState: authState === "SIGNED_IN" ? "READY" : "OFFLINE",
    agentBuildHash: authState === "SIGNED_IN" ? MOCK_AGENT_BUILD_HASH : null,
    ...(authState === "SIGNED_IN" ? { settingsScopeIds: MOCK_SETTINGS_SCOPE_IDS } : {}),
    enabledMethods: [
      "desktop.bootstrap",
      "auth.signIn",
      "auth.signOut",
      ...(authState === "SIGNED_IN"
        ? ([
            "shared.listProjects",
            "shared.listIssues",
            "shared.getNotifications",
            "shared.ackNotification",
            "shared.getIssue",
            "shared.listIssueActivity",
            "shared.getIssueFindingStatus",
            "shared.transitionIssue",
            "shared.updateIssue",
            "shared.getIssueCounts",
            "shared.getCurrentUser",
            "assets.exportIssues",
            "shared.addIssueComment",
            "shared.createIssue",
            "shared.readAudit",
            "shared.listFamilies",
            "shared.listDocuments",
            "shared.listDevices",
            "shared.revokeDevice",
            "shared.listModels",
            "shared.listReferences",
            "shared.createReference",
            "shared.approveReference",
            "shared.archiveReference",
            "shared.getDocument",
            "shared.createProject",
            "shared.getProject",
            "shared.updateProject",
            "shared.archiveProject",
            "shared.cloneProject",
            "shared.listMembers",
            "shared.manageMembers",
            "shared.finalizeUpload",
            "shared.getJob",
            "shared.cancelJob",
            "shared.getDocumentPages",
            "shared.createDocument",
            "shared.createDocumentRevision",
            "shared.getConfigVersion",
            "shared.publishProjectConfig",
            "shared.listBasisVersions",
            "shared.createBasisVersion",
            "shared.approveBasis",
            "assets.export",
            "assets.pick",
            "assets.upload",
            "assets.uploadViewpointImage",
            "assets.getViewpointImage",
            "assets.getIssueEvidenceImage",
            "shared.createViewpoint",
            "shared.getViewpoint",
            "local.localHandshake",
            "local.localContext",
            "local.listOpenDocuments",
            "local.captureViewpoint",
            "local.getViewpointImage",
            "desktop.focusServerViewpoint",
            "local.startSnapshot",
            "local.getSnapshotPage",
            "desktop.publishSnapshot",
            "shared.getModelSnapshot",
            "shared.listRulesetVersions",
            "shared.startCheck",
            "shared.getCheckRun",
            "shared.listCheckRuns",
            "shared.listFindings",
            "shared.getSettings",
            "shared.saveSettings",
          ] as const)
        : []),
    ],
  });

  /** Sticky injected error: every matching list call fails while the flag is set. */
  const injected = <M extends BridgeMethod>(method: M, name: MockErrorMethod): BridgeResponse<M> | null => {
    const { errorStatus, errorMethod } = options.readErrorOptions?.() ?? options;
    if (errorStatus === undefined || (errorMethod !== undefined && errorMethod !== name)) return null;
    // Export is not a list call, so it fails only when named; 409 means "export in progress" and fits no other method.
    if (name === "assets.export" && errorMethod !== name) return null;
    if (errorStatus === 409 && name !== "assets.export") return null;
    const body = ERROR_BODIES[errorStatus];
    return fail(method, errorStatus, body.code, body.message, body.retryable);
  };

  const unauthenticated = <M extends BridgeMethod>(method: M): BridgeResponse<M> | null =>
    authState === "SIGNED_IN" ? null : fail(method, 401, "UNAUTHENTICATED", "Not signed in (mock).");

  const invalidCursor = <M extends BridgeMethod>(method: M) =>
    fail(method, 422, "UNPROCESSABLE_ENTITY", "Invalid cursor (mock).");

  const bootstrap = async (_payload: Parameters<BridgeApi["desktop"]["bootstrap"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"desktop.bootstrap">> => {
    await delay();
    if (signInPending && authState === "AUTHENTICATING") {
      authState = "SIGNED_IN";
      signInPending = false;
    }
    return ok("desktop.bootstrap", bootstrapResult());
  };
  const signIn = async (_payload: Parameters<BridgeApi["auth"]["signIn"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"auth.signIn">> => {
    await delay();
    if (authState !== "SIGNED_IN") {
      authState = "AUTHENTICATING";
      signInPending = true;
    }
    return ok("auth.signIn", bootstrapResult());
  };
  const signOut = async (_payload: Parameters<BridgeApi["auth"]["signOut"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"auth.signOut">> => {
    await delay();
    authState = "SIGNED_OUT";
    signInPending = false;
    return ok("auth.signOut", bootstrapResult());
  };

  const listProjects = async (payload: Payload<"listProjects">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listProjects">> => {
    const method = "shared.listProjects";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "listProjects");
    if (denied) return denied;
    const query: Query = payload.query ?? {};
    const rows = projects
      .filter((r) => matchesText(query["q"], r.project.code, r.project.name))
      .filter((r) => query["status"] === undefined || query["status"] === "" || (query["status"] === "ARCHIVED") === r.project.archived)
      .filter((r) => !query["discipline"] || r.discipline === query["discipline"])
      .filter((r) => !query["phase"] || r.project.phase === query["phase"])
      .filter((r) => query["memberOnly"] !== true || r.member)
      .map((r) => r.project);
    const result = page(rows, query);
    return result ? ok(method, result) : invalidCursor(method);
  };

  /** The issue as the current user sees it: allowedActions depend on who asks. */
  const present = (record: MockIssueRecord, caps: ReadonlySet<string>, archived: boolean): MockIssueRecord["issue"] => ({
    ...record.issue,
    allowedActions: allowedActionsFor(record.issue.status, caps, record.issue.assigneeId === currentUser().id, archived),
    attachmentRevisionIds: [...record.issue.attachmentRevisionIds],
  });
  const presenter = (projectId: string) => {
    const caps = capabilitiesOf(projectId, currentUser().id);
    const archived = projects.find((r) => r.project.id === projectId)?.project.archived === true;
    return (record: MockIssueRecord) => present(record, caps, archived);
  };

  const listIssues = async (payload: Payload<"listIssues">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listIssues">> => {
    const method = "shared.listIssues";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "listIssues");
    if (denied) return denied;
    const query: Query = payload.query ?? {};
    const records = issuesByProject.get(payload.path.projectId);
    if (!records) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const invalid = validateIssueQuery(query);
    if (invalid.length > 0) return invalidIssueQuery(method, invalid);
    const now = new Date();
    const zone = projectZone(payload.path.projectId);
    const viewer = viewerOf(payload.path.projectId);
    const show = presenter(payload.path.projectId);
    const rows = records.filter((r) => matchesIssueQuery(r, query, now, zone, viewer)).map(show);
    const result = page(rows, query);
    return result ? ok(method, result) : invalidCursor(method);
  };

  const projectZone = (projectId: string): string => projects.find((r) => r.project.id === projectId)?.project.timezone ?? "UTC";

  const invalidIssueQuery = <M extends BridgeMethod>(method: M, errors: { path: string; message: string }[]) =>
    fail(method, 422, "VALIDATION_FAILED", "The issue query is invalid (mock).", false, undefined, errors.map((e) => ({ ...e, code: "invalid" })));

  const UPDATE_FIELDS = ["title", "description", "severity", "dueDate"] as const;
  /** The backend's CSV export row cap, echoed in EXPORT_TOO_LARGE details. */
  const EXPORT_ROW_LIMIT = 5000;

  const updateIssue = async (payload: Payload<"updateIssue">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.updateIssue">> => {
    const method = "shared.updateIssue";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { projectId, issueId } = payload.path;
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      const record = findIssue(projectId, issueId);
      if (!record) return fail(method, 404, "NOT_FOUND", "Unknown issue (mock).");
      if (!capabilitiesOf(projectId, currentUser().id).has("issue.manage")) return fail(method, 403, "FORBIDDEN", "Capability denied (mock).");
      // ?mockConflict=1: somebody else edits the issue first, once.
      const wantsConflict = bridgeOptions.readConflict?.() === true;
      if (!wantsConflict) conflictServed = false;
      if (wantsConflict && !conflictServed) {
        conflictServed = true;
        record.issue.title = `${record.issue.title.slice(0, 180)} (sửa bởi người khác)`.slice(0, 200);
        record.issue.revision += 1;
        record.issue.updatedAt = new Date().toISOString();
        appendActivity(record, { kind: "EDITED", actorId: null, changedFields: ["title"] });
        return fail(method, 409, "PRECONDITION_FAILED_STALE", "The issue changed; reload it (mock).", false, { currentRevision: record.issue.revision });
      }
      const rejected = checkIfMatch(method, payload.header, record);
      if (rejected) return rejected;
      if (record.issue.status === "CLOSED") return fail(method, 409, "ISSUE_CLOSED", "A closed issue cannot be edited (mock).");
      const body: Record<string, unknown> = payload.body;
      const errors: { path: string; code: string; message: string }[] = [];
      const bad = (field: string, message: string) => errors.push({ path: `/body/${field}`, code: "invalid", message });
      const keys = Object.keys(body);
      if (keys.length === 0) errors.push({ path: "/body", code: "invalid", message: "at least one field is required" });
      for (const key of keys) {
        const value = body[key];
        if (!(UPDATE_FIELDS as readonly string[]).includes(key)) bad(key, "unknown field");
        else if (key === "title" && (typeof value !== "string" || value.length < 1 || value.length > 200)) bad(key, "title must be 1-200 characters");
        else if (key === "description" && (typeof value !== "string" || value.length > 10000)) bad(key, "description must be at most 10000 characters");
        else if (key === "severity" && !(ISSUE_SEVERITIES as readonly unknown[]).includes(value)) bad(key, "unknown severity");
        else if (key === "dueDate" && value !== null && !isCalendarDate(value)) bad(key, "dueDate must be a date or null");
      }
      if (errors.length > 0) return fail(method, 422, "VALIDATION_FAILED", "The issue body is invalid (mock).", false, undefined, errors);
      const { title, description, severity, dueDate } = payload.body;
      const next = {
        title: title ?? record.issue.title,
        description: description ?? record.issue.description,
        severity: severity ?? record.issue.severity,
        dueDate: dueDate === undefined ? record.issue.dueDate : dueDate,
      };
      const changed =
        next.title !== record.issue.title ||
        next.description !== record.issue.description ||
        next.severity !== record.issue.severity ||
        next.dueDate !== record.issue.dueDate;
      if (changed) {
        const changedFields = UPDATE_FIELDS.filter((f) => next[f] !== record.issue[f]);
        Object.assign(record.issue, next, { revision: record.issue.revision + 1, updatedAt: new Date().toISOString() });
        appendActivity(record, { kind: "EDITED", actorId: currentUser().id, changedFields });
      }
      return ok(method, present(record, capabilitiesOf(projectId, currentUser().id), isArchived(projectId)), { etag: etagOf(record.issue) });
    });
  };

  const getCurrentUser = async (_payload: Payload<"getCurrentUser">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getCurrentUser">> => {
    const method = "shared.getCurrentUser";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const user = currentUser();
    return ok(method, { userId: user.id, displayName: user.displayName, email: `${user.key.toLowerCase()}@example.invalid` });
  };
  const getIssueCounts = async (payload: Payload<"getIssueCounts">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getIssueCounts">> => {
    const method = "shared.getIssueCounts";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const records = issuesByProject.get(payload.path.projectId);
    if (!records) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const query: Query = payload.query ?? {};
    const invalid = validateIssueQuery(query);
    if (invalid.length > 0) return invalidIssueQuery(method, invalid);
    return ok(method, countIssues(records, query, new Date(), projectZone(payload.path.projectId), viewerOf(payload.path.projectId)));
  };

  const exportIssues = async (payload: Parameters<BridgeApi["assets"]["exportIssues"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"assets.exportIssues">> => {
    const method = "assets.exportIssues";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    if (!issuesByProject.has(payload.projectId)) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const invalid = validateIssueQuery(payload.query ?? {});
    if (invalid.length > 0) return invalidIssueQuery(method, invalid);
    if (options.exportTooLarge?.() === true) {
      return fail(method, 422, "EXPORT_TOO_LARGE", "Too many issues to export (mock).", false, { limit: EXPORT_ROW_LIMIT });
    }
    return ok(method, { cancelled: false, saved: true });
  };

  const getNotifications = async (payload: Payload<"getNotifications">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getNotifications">> => {
    const method = "shared.getNotifications";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "getNotifications");
    if (denied) return denied;
    const query: Query = payload.query ?? {};
    const me = currentUser().id;
    const rows = notifications.filter((n) => n.recipientId === me && matchesText(query["q"], n.type));
    const result = page(rows, query);
    return result ? ok(method, result) : invalidCursor(method);
  };

  const ackNotification = async (payload: Payload<"ackNotification">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.ackNotification">> => {
    const method = "shared.ackNotification";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const found = notifications.find((n) => n.id === payload.path.notificationId && n.recipientId === currentUser().id);
    if (!found) return fail(method, 404, "NOT_FOUND", "Unknown notification (mock).");
    // Idempotent: acknowledging a read notification keeps its original readAt.
    found.readAt ??= new Date().toISOString();
    return ok(method, { ...found });
  };

  const etagOf = (issue: { id: string; revision: number }): string => `W/"${issue.id}-${issue.revision}"`;

  const findIssue = (projectId: string, issueId: string): MockIssueRecord | undefined =>
    issuesByProject.get(projectId)?.find((r) => r.issue.id === issueId);

  /** Replays the first result of an intentId; a different request under it conflicts. */
  const withIntent = async <M extends BridgeMethod>(
    method: M,
    intentId: string | undefined,
    request: unknown,
    run: () => BridgeResponse<M>,
  ): Promise<BridgeResponse<M>> => {
    const fingerprint = canonicalJson([method, request]);
    const seen = intentId === undefined ? undefined : intents.get(intentId);
    if (seen) {
      return seen.fingerprint === fingerprint
        ? (seen.frame as BridgeResponse<M>)
        : fail(method, 409, "IDEMPOTENCY_CONFLICT", "intentId reused with a different body (mock).");
    }
    const frame = run();
    if (intentId !== undefined) intents.set(intentId, { fingerprint, frame });
    return frame;
  };

  /** If-Match gate shared by the issue mutations: missing -> 428, stale -> 409. */
  const checkIfMatch = <M extends BridgeMethod>(method: M, header: Partial<Payload<"transitionIssue">["header"]> | undefined, record: MockIssueRecord): BridgeResponse<M> | null => {
    const sent = header?.["If-Match"];
    if (sent === undefined || sent === "") return fail(method, 428, "PRECONDITION_REQUIRED", "If-Match is required (mock).");
    if (sent !== etagOf(record.issue)) {
      return fail(method, 409, "PRECONDITION_FAILED_STALE", "The issue changed; reload it (mock).", false, { currentRevision: record.issue.revision });
    }
    return null;
  };

  const isArchived = (projectId: string): boolean => projects.find((r) => r.project.id === projectId)?.project.archived === true;
  const forbidden = <M extends BridgeMethod>(method: M) => fail(method, 403, "FORBIDDEN", "Capability denied (mock).");

  /** Appends one timeline entry (ids ascend, so id order is insertion order). */
  const appendActivity = (record: MockIssueRecord, entry: Partial<ActivityEntry> & Pick<ActivityEntry, "kind" | "actorId">): ActivityEntry => {
    const log = timelineOf(record);
    activityCount += 1;
    const full: ActivityEntry = {
      id: mockUuid(0xa1000000, activityCount),
      issueId: record.issue.id,
      at: new Date().toISOString(),
      note: "",
      fromStatus: null,
      toStatus: null,
      previousAssigneeId: null,
      newAssigneeId: null,
      changedFields: [],
      evidenceRevisionIds: [],
      repairRevisionId: null,
      ...entry,
    };
    log.push(full);
    return full;
  };
  const timelineOf = (record: MockIssueRecord): ActivityEntry[] => {
    let log = activityByIssue.get(record.issue.id);
    if (log === undefined) {
      log = [];
      activityByIssue.set(record.issue.id, log);
      activityCount += 1;
      log.push({
        id: mockUuid(0xa1000000, activityCount),
        issueId: record.issue.id,
        at: record.issue.createdAt,
        actorId: record.issue.createdBy ?? null,
        kind: "CREATED",
        note: "",
        fromStatus: null,
        toStatus: record.issue.status,
        previousAssigneeId: null,
        newAssigneeId: record.issue.assigneeId,
        changedFields: [],
        evidenceRevisionIds: [...record.issue.attachmentRevisionIds],
        repairRevisionId: null,
      });
    }
    return log;
  };

  /** One notification per recipient, never to the actor. */
  const notify = (type: NotificationType, recipients: Iterable<string | null | undefined>, record: MockIssueRecord): void => {
    const actor = currentUser().id;
    for (const recipientId of new Set(recipients)) {
      if (recipientId === undefined || recipientId === null || recipientId === actor) continue;
      notificationCount += 1;
      notifications.unshift({
        id: mockUuid(0xa2000000, notificationCount),
        eventId: mockUuid(0xa3000000, notificationCount),
        recipientId,
        projectId: record.issue.projectId,
        issueId: record.issue.id,
        type,
        createdAt: new Date().toISOString(),
        readAt: null,
        issueCode: record.issue.code,
        issueTitle: record.issue.title,
      });
    }
  };

  /** 422 pointer for the first evidence id that is not an unrejected ISSUE_EVIDENCE upload of this project, else null. */
  const evidenceProblem = (projectId: string, field: string, ids: readonly string[], max = MAX_EVIDENCE): { path: string; message: string } | null => {
    if (ids.length > max) return { path: `/body/${field}`, message: `at most ${max} items` };
    for (const [index, id] of ids.entries()) {
      if (ids.indexOf(id) !== index) return { path: `/body/${field}/${index}`, message: "duplicate id" };
      const revision = evidenceRevisions.get(id);
      if (revision?.projectId !== projectId || sources.get(id) === "REJECTED") {
        return { path: `/body/${field}/${index}`, message: "not an ISSUE_EVIDENCE upload of this project, or it was rejected" };
      }
    }
    return null;
  };
  const invalidField = <M extends BridgeMethod>(method: M, path: string, message: string, code = "invalid") =>
    fail(method, 422, "VALIDATION_FAILED", message, false, undefined, [{ path, code, message }]);

  const getIssue = async (payload: Payload<"getIssue">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getIssue">> => {
    const method = "shared.getIssue";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "getIssue");
    if (denied) return denied;
    const record = findIssue(payload.path.projectId, payload.path.issueId);
    if (!record) return fail(method, 404, "NOT_FOUND", "Unknown issue (mock).");
    return ok(method, presenter(payload.path.projectId)(record), { etag: etagOf(record.issue) });
  };

  const listIssueActivity = async (payload: Payload<"listIssueActivity">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listIssueActivity">> => {
    const method = "shared.listIssueActivity";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const record = findIssue(payload.path.projectId, payload.path.issueId);
    if (!record) return fail(method, 404, "NOT_FOUND", "Unknown issue (mock).");
    const query: Query = payload.query ?? {};
    const limit = query["limit"];
    if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)) {
      return invalidField(method, "/query/limit", `limit must be 1-${MAX_LIMIT}`);
    }
    const result = keysetPage(timelineOf(record), query, (entry) => entry.id);
    return result ? ok(method, { items: result.items.map((e) => ({ ...e, changedFields: [...e.changedFields], evidenceRevisionIds: [...e.evidenceRevisionIds] })), nextCursor: result.nextCursor }) : invalidCursor(method);
  };

  const transitionIssue = async (payload: Payload<"transitionIssue">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.transitionIssue">> => {
    const method = "shared.transitionIssue";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { projectId, issueId } = payload.path;
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      const record = findIssue(projectId, issueId);
      if (!record) return fail(method, 404, "NOT_FOUND", "Unknown issue (mock).");
      const actor = currentUser().id;
      const caps = capabilitiesOf(projectId, actor);
      if (!caps.has("project.read")) return forbidden(method);
      if (isArchived(projectId)) return archivedProject(method);
      const rejected = checkIfMatch(method, payload.header, record);
      if (rejected) return rejected;
      const { action, note, evidenceRevisionIds, repairRevisionId, newAssigneeId } = payload.body;
      const rule = TRANSITIONS[action];
      // Same order as the backend: legality (409), authority (403), then fields (422).
      if (rule === undefined || !rule.from.includes(record.issue.status)) {
        return fail(method, 409, "ISSUE_TRANSITION_INVALID", "The action is not allowed from the current status (mock).", false, { from: record.issue.status, action });
      }
      const previousAssignee = record.issue.assigneeId;
      if (authorityDenied(action, caps, actor === previousAssignee)) return forbidden(method);
      const needsNote = action !== "TRIAGE" && action !== "START";
      if (needsNote && note.trim() === "") return invalidField(method, "/body/note", "note is required", "required");
      if (action === "SUBMIT" && evidenceRevisionIds.length === 0 && repairRevisionId === undefined) {
        return invalidField(method, "/body/evidenceRevisionIds", "evidenceRevisionIds is required", "required");
      }
      if (action === "VERIFY_CLOSE" && evidenceRevisionIds.length === 0 && repairRevisionId === undefined) {
        return invalidField(method, "/body/evidenceRevisionIds", "evidenceRevisionIds or repairRevisionId is required", "required");
      }
      const bad = evidenceProblem(projectId, "evidenceRevisionIds", evidenceRevisionIds);
      if (bad) return invalidField(method, bad.path, bad.message);
      if (action === "REASSIGN") {
        if (newAssigneeId === undefined) return invalidField(method, "/body/newAssigneeId", "newAssigneeId is required", "required");
        if (newAssigneeId === previousAssignee) return invalidField(method, "/body/newAssigneeId", "newAssigneeId is unchanged");
      }
      const assignable = (userId: string) => capabilitiesOf(projectId, userId).has("member.write");
      if (newAssigneeId !== undefined && (action === "TRIAGE" || action === "REASSIGN") && !assignable(newAssigneeId)) {
        return invalidField(method, "/body/newAssigneeId", "newAssigneeId must be an active member who can be assigned");
      }
      const reassigned = newAssigneeId !== undefined && (action === "TRIAGE" || action === "REASSIGN") && newAssigneeId !== previousAssignee;
      const fromStatus = record.issue.status;
      record.issue.status = rule.to;
      if (reassigned) record.issue.assigneeId = newAssigneeId;
      record.issue.revision += 1;
      record.issue.updatedAt = new Date().toISOString();
      appendActivity(record, {
        kind: ACTION_KIND[action],
        actorId: actor,
        note,
        fromStatus,
        toStatus: rule.to,
        previousAssigneeId: reassigned ? previousAssignee : null,
        newAssigneeId: reassigned ? newAssigneeId : null,
        evidenceRevisionIds: [...evidenceRevisionIds],
        repairRevisionId: repairRevisionId ?? null,
      });
      if (reassigned) {
        notify("issue.assigned", [newAssigneeId], record);
        notify("issue.unassigned", [previousAssignee], record);
      }
      if (action === "SUBMIT") {
        const reviewers = (membersByProject.get(projectId)?.rows ?? [])
          .filter((r) => r.member.userId !== record.issue.assigneeId && capabilitiesOf(projectId, r.member.userId).has("issue.verify"))
          .map((r) => r.member.userId);
        notify("issue.submitted", reviewers, record);
      }
      if (action === "VERIFY_CLOSE") notify("issue.closed", [record.issue.assigneeId, record.issue.createdBy], record);
      if (action === "REOPEN") notify("issue.reopened", [record.issue.assigneeId, record.issue.createdBy], record);
      return ok(method, present(record, caps, false), { etag: etagOf(record.issue) });
    });
  };

  const addIssueComment = async (payload: Payload<"addIssueComment">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.addIssueComment">> => {
    const method = "shared.addIssueComment";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { projectId, issueId } = payload.path;
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      const record = findIssue(projectId, issueId);
      if (!record) return fail(method, 404, "NOT_FOUND", "Unknown issue (mock).");
      if (!capabilitiesOf(projectId, currentUser().id).has("member.write")) return forbidden(method);
      const rejected = checkIfMatch(method, payload.header, record);
      if (rejected) return rejected;
      if (payload.body.attachmentRevisionIds.length > MAX_COMMENT_ATTACHMENTS) {
        return invalidField(method, "/body/attachmentRevisionIds", `at most ${MAX_COMMENT_ATTACHMENTS} items`, "maxItems");
      }
      // Like the backend, a repeated id on a comment is folded, not refused.
      const attachments = [...new Set(payload.body.attachmentRevisionIds)];
      const bad = evidenceProblem(projectId, "attachmentRevisionIds", attachments, MAX_COMMENT_ATTACHMENTS);
      if (bad) return invalidField(method, bad.path, bad.message);
      commentCount += 1;
      const comment = {
        id: mockUuid(0xa4000000, commentCount),
        issueId,
        authorId: currentUser().id,
        text: payload.body.text,
        attachmentRevisionIds: attachments,
        createdAt: new Date().toISOString(),
      };
      appendActivity(record, { kind: "COMMENTED", actorId: comment.authorId, at: comment.createdAt, note: comment.text, evidenceRevisionIds: [...attachments] });
      notify("issue.commented", [record.issue.assigneeId, record.issue.createdBy], record);
      return ok(method, comment, { statusCode: 201 });
    });
  };

  const createIssue = async (payload: Payload<"createIssue">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.createIssue">> => {
    const method = "shared.createIssue";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { projectId } = payload.path;
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      const records = issuesByProject.get(projectId);
      if (!records) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
      const actor = currentUser().id;
      const caps = capabilitiesOf(projectId, actor);
      if (!caps.has("issue.manage")) return forbidden(method);
      if (isArchived(projectId)) return archivedProject(method);
      const { source: requested, viewpointId, findingId, duplicateReason } = payload.body;
      // Same 422s as the backend issue: ISSUE_SOURCE_UNAVAILABLE names the offending field.
      const unavailable = (path: string, message: string) =>
        fail(method, 422, "ISSUE_SOURCE_UNAVAILABLE", message, false, undefined, [{ path, code: "invalid", message }]);
      if (requested.kind === "DOCUMENT") return unavailable("/body/source/kind", "DOCUMENT sources are not supported yet");
      if (duplicateReason !== undefined && findingId === undefined) return unavailable("/body/duplicateReason", "duplicateReason needs a findingId");
      let findingFingerprint: string | undefined;
      if (findingId !== undefined) {
        const meta = findingMeta.get(findingId);
        const run = meta === undefined ? undefined : checkRuns.get(meta.runId);
        if (meta === undefined || run?.projectId !== projectId) return unavailable("/body/findingId", "findingId is not a finding of this project");
        if (meta.finding.status !== "FAIL") return unavailable("/body/findingId", "only a FAIL finding can become an issue");
        if (requested.kind !== "MODEL") return unavailable("/body/source/kind", "a finding issue needs a MODEL source");
        if (requested.snapshotId !== run.snapshotId) return unavailable("/body/source/snapshotId", "snapshotId is not the finding's snapshot");
        if (requested.bindingId !== snapshotBinding(run.snapshotId)) return unavailable("/body/source/bindingId", "bindingId is not the finding's binding");
        findingFingerprint = meta.fingerprint;
        const linked = records.find((r) => r.findingFingerprint === findingFingerprint && r.issue.status !== "CLOSED");
        if (linked && duplicateReason === undefined) {
          return fail(method, 409, "FINDING_ALREADY_LINKED", "The finding already has an open issue (mock).", false, { issueId: linked.issue.id });
        }
      } else if (requested.kind === "MODEL") {
        // R2-ISSUE-01: a review source has its image.
        if (viewpointId === undefined) return unavailable("/body/viewpointId", "a MODEL source needs a viewpointId");
        if (requested.snapshotId !== undefined) return unavailable("/body/source/snapshotId", "snapshotId needs a findingId");
        if (requested.bindingId === undefined || !bindingsByProject.get(projectId)?.has(requested.bindingId)) {
          return unavailable("/body/source/bindingId", "bindingId is not a binding of this project");
        }
      }
      if (viewpointId !== undefined) {
        const stored = viewpoints.get(viewpointId);
        if (stored?.projectId !== projectId) return unavailable("/body/viewpointId", "viewpointId is not a viewpoint of this project");
        if (requested.kind === "MODEL" && stored.viewpoint.target?.context.bindingId !== requested.bindingId) {
          return unavailable("/body/viewpointId", "the viewpoint belongs to another binding");
        }
      }
      const attachments = [...(payload.body.attachmentRevisionIds ?? [])];
      const badAttachment = evidenceProblem(projectId, "attachmentRevisionIds", attachments);
      if (badAttachment) return invalidField(method, badAttachment.path, badAttachment.message);
      if (!capabilitiesOf(projectId, payload.body.assigneeId).has("member.write")) {
        return invalidField(method, "/body/assigneeId", "assignee must be an active member who can be assigned");
      }
      if (!isAttachmentList(attachments)) return invalidField(method, "/body/attachmentRevisionIds", "at most 10 items");
      const number = (issueNumbers.get(projectId) ?? 0) + 1;
      issueNumbers.set(projectId, number);
      issueSeq += 1;
      const now = new Date().toISOString();
      const issue = {
        id: `00000000-0000-4000-8000-${(0xc0000000 + issueSeq).toString(16).padStart(12, "0")}`,
        projectId,
        revision: 1,
        code: `ISS-${number}`,
        allowedActions: [] as TransitionAction[],
        attachmentRevisionIds: attachments,
        status: "OPEN" as const,
        title: payload.body.title,
        assigneeId: payload.body.assigneeId,
        source: requested.kind === "MODEL" ? { kind: "MODEL" as const, bindingId: requested.bindingId } : { kind: "GENERAL" as const },
        ...(viewpointId !== undefined ? { viewpointId } : {}),
        createdAt: now,
        description: payload.body.description,
        severity: payload.body.severity,
        dueDate: payload.body.dueDate ?? null,
        createdBy: actor,
        updatedAt: now,
        findingId: findingId ?? null,
      };
      // Newest first, matching the seeded order (createdAt descending).
      const record: MockIssueRecord = { issue, discipline: "ARCH", ...(findingFingerprint === undefined ? {} : { findingFingerprint }) };
      records.unshift(record);
      timelineOf(record);
      notify("issue.assigned", [issue.assigneeId], record);
      return ok(method, present(record, caps, false), { statusCode: 201, etag: etagOf(issue) });
    });
  };

  const readAudit = async (payload: Payload<"readAudit">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.readAudit">> => {
    const method = "shared.readAudit";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "readAudit");
    if (denied) return denied;
    const events = auditByProject.get(payload.path.projectId);
    if (!events) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const query: Query = payload.query ?? {};
    const rows = events.filter((e) => matchesText(query["q"], e.action, e.actorId, e.entityId, e.outcome));
    const result = keysetPage(rows, query, (event) => event.id);
    return result ? ok(method, result) : invalidCursor(method);
  };

  const listFamilies = async (payload: Payload<"listFamilies">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listFamilies">> => {
    const method = "shared.listFamilies";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "listFamilies");
    if (denied) return denied;
    const query: Query = payload.query ?? {};
    const rows = data.families
      .filter((f) => matchesText(query["q"], f.name, f.category, ...f.types.map((t) => t.name)))
      .filter((f) => !query["status"] || f.qaState === query["status"])
      .filter((f) => !query["catalogId"] || f.catalogId === query["catalogId"])
      .filter((f) => !query["typeId"] || f.types.some((t) => t.id === query["typeId"]));
    const result = keysetPage(rows, query, (family) => family.id);
    return result ? ok(method, result) : invalidCursor(method);
  };

  const listDocuments = async (payload: Payload<"listDocuments">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listDocuments">> => {
    const method = "shared.listDocuments";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "listDocuments");
    if (denied) return denied;
    const docs = documentsByProject.get(payload.path.projectId);
    if (!docs) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const query: Query = payload.query ?? {};
    const rows = docs
      .filter((d) => matchesText(query["q"], d.code, d.name))
      .filter((d) => !query["status"] || d.state === query["status"]);
    const result = keysetPage(rows, query, (document) => document.id);
    return result ? ok(method, result) : invalidCursor(method);
  };

  /** Contract range 1-100; the new methods reject instead of clamping. */
  const badLimit = <M extends BridgeMethod>(method: M, query: Query): BridgeResponse<M> | null => {
    const limit = query["limit"];
    return limit === undefined || (Number.isInteger(limit) && Number(limit) >= 1 && Number(limit) <= MAX_LIMIT)
      ? null
      : fail(method, 422, "UNPROCESSABLE_ENTITY", "limit must be between 1 and 100 (mock).");
  };

  /** Opaque to the client; the mock derives it from the document revision. */
  const documentEtag = (d: MockDocument): string => `W/"doc-${d.id}-${d.revision}"`;
  /** documentId -> labels of its revisions, for the uniqueness check. */
  const revisionLabels = new Map<string, Set<string>>();

  const getDocument = async (payload: Payload<"getDocument">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getDocument">> => {
    const method = "shared.getDocument";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const found = documentsByProject.get(payload.path.projectId)?.find((d) => d.id === payload.path.documentId);
    return found ? ok(method, { ...found }, { etag: documentEtag(found) }) : fail(method, 404, "NOT_FOUND", "Unknown document (mock).");
  };

  const listModels = async (payload: Payload<"listModels">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listModels">> => {
    const method = "shared.listModels";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const models = modelsByProject.get(payload.path.projectId);
    if (!models) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const query: Query = payload.query ?? {};
    const rejected = badLimit(method, query);
    if (rejected) return rejected;
    const rows = models
      .filter((m) => matchesText(query["q"], m.displayName, m.documentKey))
      .filter((m) => !query["status"] || m.state === query["status"]);
    const result = keysetPage(rows, query, (model) => model.id);
    return result ? ok(method, result) : invalidCursor(method);
  };

  const listReferences = async (payload: Payload<"listReferences">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listReferences">> => {
    const method = "shared.listReferences";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const references = referencesByProject.get(payload.path.projectId);
    if (!references) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const query: Query = payload.query ?? {};
    const rejected = badLimit(method, query);
    if (rejected) return rejected;
    const rows = references
      .filter((r) => matchesText(query["q"], r.code, r.title))
      .filter((r) => !query["status"] || r.state === query["status"])
      .filter((r) => !query["discipline"] || r.discipline === query["discipline"]);
    const result = keysetPage(rows, query, (reference) => reference.id);
    return result ? ok(method, { ...result, items: result.items.map((r) => ({ ...r })) }) : invalidCursor(method);
  };

  const mockUuid = (base: number, n: number): string => `00000000-0000-4000-8000-${(base + n).toString(16).padStart(12, "0")}`;

  /** Adds a project with empty children; the caller is its only member, as PROJECT_MANAGER. */
  const registerProject = (project: MockProjectRecord["project"]): void => {
    projects.push({ project, discipline: "ARCH", member: true });
    issuesByProject.set(project.id, []);
    documentsByProject.set(project.id, []);
    modelsByProject.set(project.id, []);
    referencesByProject.set(project.id, []);
    basisByProject.set(project.id, []);
    auditByProject.set(project.id, []);
    membersByProject.set(project.id, {
      revision: 1,
      rows: [{ member: { userId: MOCK_USER_ID, roles: ["PROJECT_MANAGER"], active: true, revision: 1, displayName: MOCK_USERS[0]!.displayName }, openIssueCount: 0, pendingApprovalCount: 0 }],
    });
  };

  const createProject = async (payload: Payload<"createProject">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.createProject">> => {
    const method = "shared.createProject";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { body: payload.body }, () => {
      const checked = validate("project-create", payload.body);
      if (!checked.ok) {
        return fail(method, 422, "VALIDATION_FAILED", "The project body is invalid (mock).", false, { errors: checked.errors });
      }
      if (projects.some((r) => r.project.code === payload.body.code)) {
        return fail(method, 409, "PROJECT_CODE_CONFLICT", "A project with this code already exists (mock).");
      }
      createdProjectCount += 1;
      const project = {
        id: `00000000-0000-4000-8000-${(0xd0000000 + createdProjectCount).toString(16).padStart(12, "0")}`,
        ...payload.body,
        archived: false,
        revision: 1,
        settingsScopeId: `00000000-0000-4000-8000-${(0xe0000000 + createdProjectCount).toString(16).padStart(12, "0")}`,
      };
      registerProject(project);
      return ok(method, { ...project }, { statusCode: 201 });
    });
  };

  const projectEtag = (p: { id: string; revision: number }): string => `W/"p-${p.id}-${p.revision}"`;
  const membersEtag = (projectId: string, revision: number): string => `W/"m-${projectId}-${revision}"`;
  const findProject = (projectId: string): MockProjectRecord["project"] | undefined =>
    projects.find((r) => r.project.id === projectId)?.project;
  const unknownProject = <M extends BridgeMethod>(method: M) => fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
  const archivedProject = <M extends BridgeMethod>(method: M) =>
    fail(method, 409, "PROJECT_ARCHIVED", "The project is archived and takes no new writes (mock).");
  /** Missing If-Match -> 428, stale -> 409. */
  const checkEtag = <M extends BridgeMethod>(method: M, header: { "If-Match"?: string } | undefined, current: string, currentRevision: number): BridgeResponse<M> | null => {
    const sent = header?.["If-Match"];
    if (sent === undefined || sent === "") return fail(method, 428, "PRECONDITION_REQUIRED", "If-Match is required (mock).");
    if (sent !== current) return fail(method, 409, "PRECONDITION_FAILED_STALE", "The resource changed; reload it (mock).", false, { currentRevision });
    return null;
  };
  const bodyErrors = (errors: { path: string; code: string; message: string }[]) =>
    errors.map((e) => ({ ...e, path: `/body${e.path}` }));

  const getProject = async (payload: Payload<"getProject">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getProject">> => {
    const method = "shared.getProject";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const project = findProject(payload.path.projectId);
    if (!project) return unknownProject(method);
    return ok(method, { ...project }, { etag: projectEtag(project) });
  };

  const updateProject = async (payload: Payload<"updateProject">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.updateProject">> => {
    const method = "shared.updateProject";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const project = findProject(payload.path.projectId);
      if (!project) return unknownProject(method);
      if (project.archived) return archivedProject(method);
      const rejected = checkEtag(method, payload.header, projectEtag(project), project.revision);
      if (rejected) return rejected;
      const checked = validate("project-update", payload.body);
      if (!checked.ok) {
        return fail(method, 422, "VALIDATION_FAILED", "The project body is invalid (mock).", false, undefined, bodyErrors(checked.errors));
      }
      const next = { ...project, ...payload.body };
      if (next.startDate !== undefined && next.endDate !== undefined && next.endDate < next.startDate) {
        return fail(method, 422, "VALIDATION_FAILED", "endDate is before startDate (mock).", false, undefined, [
          { path: "/body/endDate", code: "endDate", message: "endDate must not be before startDate" },
        ]);
      }
      if (payload.body.code !== undefined && projects.some((r) => r.project.id !== project.id && r.project.code === payload.body.code)) {
        return fail(method, 409, "PROJECT_CODE_CONFLICT", "A project with this code already exists (mock).");
      }
      Object.assign(project, payload.body, { revision: project.revision + 1 });
      return ok(method, { ...project }, { etag: projectEtag(project) });
    });
  };

  const archiveProject = async (payload: Payload<"archiveProject">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.archiveProject">> => {
    const method = "shared.archiveProject";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const project = findProject(payload.path.projectId);
      if (!project) return unknownProject(method);
      if (project.archived) return archivedProject(method);
      const rejected = checkEtag(method, payload.header, projectEtag(project), project.revision);
      if (rejected) return rejected;
      const checked = validate("archive-command", payload.body);
      if (!checked.ok) {
        return fail(method, 422, "VALIDATION_FAILED", "The archive body is invalid (mock).", false, undefined, bodyErrors(checked.errors));
      }
      project.archived = true;
      project.revision += 1;
      return ok(method, { ...project }, { etag: projectEtag(project) });
    });
  };

  const cloneProject = async (payload: Payload<"cloneProject">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.cloneProject">> => {
    const method = "shared.cloneProject";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const source = findProject(payload.path.projectId);
      if (!source) return unknownProject(method);
      // An archived source may be cloned: the clone starts active.
      const rejected = checkEtag(method, payload.header, projectEtag(source), source.revision);
      if (rejected) return rejected;
      const checked = validate("project-clone", payload.body);
      if (!checked.ok) {
        return fail(method, 422, "VALIDATION_FAILED", "The clone body is invalid (mock).", false, undefined, bodyErrors(checked.errors));
      }
      // The clone command schema has no length caps; the resulting project does.
      const metadata = validate("project-update", { code: payload.body.newCode, name: payload.body.newName });
      if (!metadata.ok) {
        const errors = metadata.errors.map((error) => ({
          ...error,
          path: error.path === "/code" ? "/newCode" : "/newName",
        }));
        return fail(method, 422, "VALIDATION_FAILED", "The clone metadata is invalid (mock).", false, undefined, bodyErrors(errors));
      }
      if (projects.some((r) => r.project.code === payload.body.newCode)) {
        return fail(method, 409, "PROJECT_CODE_CONFLICT", "A project with this code already exists (mock).");
      }
      createdProjectCount += 1;
      const { startDate: _start, endDate: _end, ...inherited } = source;
      const project = {
        ...inherited,
        id: mockUuid(0xd1000000, createdProjectCount),
        code: payload.body.newCode,
        name: payload.body.newName,
        ownerId: MOCK_USER_ID,
        archived: false,
        revision: 1,
        settingsScopeId: mockUuid(0xe1000000, createdProjectCount),
      };
      registerProject(project);
      return ok(method, { ...project }, { statusCode: 201, etag: projectEtag(project) });
    });
  };

  const listMembers = async (payload: Payload<"listMembers">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listMembers">> => {
    const method = "shared.listMembers";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const roster = membersByProject.get(payload.path.projectId);
    if (!roster) return unknownProject(method);
    const result = keysetPage(roster.rows, payload.query ?? {}, (r) => r.member.userId);
    if (!result) return invalidCursor(method);
    const etag = membersEtag(payload.path.projectId, roster.revision);
    return ok(
      method,
      { items: result.items.map((r) => ({ ...r.member, roles: [...r.member.roles] })), nextCursor: result.nextCursor, snapshotToken: etag },
      { etag },
    );
  };

  const manageMembers = async (payload: Payload<"manageMembers">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.manageMembers">> => {
    const method = "shared.manageMembers";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const { projectId } = payload.path;
      const project = findProject(projectId);
      const roster = membersByProject.get(projectId);
      if (!project || !roster) return unknownProject(method);
      if (project.archived) return archivedProject(method);
      const rejected = checkEtag(method, payload.header, membersEtag(projectId, roster.revision), roster.revision);
      if (rejected) return rejected;
      const checked = validate("membership-update", payload.body);
      if (!checked.ok) {
        return fail(method, 422, "VALIDATION_FAILED", "The members body is invalid (mock).", false, undefined, bodyErrors(checked.errors));
      }
      // Changes apply in order to a working copy, so one failing change leaves the roster untouched.
      const rows: MockMemberRecord[] = roster.rows.map((r) => ({ ...r, member: { ...r.member, roles: [...r.member.roles] } }));
      const activeManagers = () => rows.filter((r) => r.member.active && r.member.roles.includes("PROJECT_MANAGER"));
      const invalid = (index: number, field: string, message: string) =>
        fail(method, 422, "VALIDATION_FAILED", message, false, undefined, [
          { path: `/body/changes/${index}/${field}`, code: field, message },
        ]);
      for (const [index, change] of payload.body.changes.entries()) {
        const target = rows.find((r) => r.member.userId === change.userId);
        const roles = change.roles?.filter((role): role is MockMemberRecord["member"]["roles"][number] =>
          ["PROJECT_MANAGER", "REVIEWER", "ENGINEER", "VIEWER"].includes(role));
        if (change.roles !== undefined && (roles?.length !== change.roles.length || roles.length === 0) && change.action !== "REMOVE") {
          return invalid(index, "roles", "roles must be one or more known project roles");
        }
        if (change.action === "ADD") {
          if (target?.member.active) return fail(method, 409, "MEMBER_ALREADY_ACTIVE", "The user is already an active member (mock).", false, { userId: change.userId });
          const nextRoles = roles ?? ["VIEWER"];
          if (target) {
            Object.assign(target.member, { roles: nextRoles, active: true, revision: target.member.revision + 1 });
          } else {
            rows.push({ member: { userId: change.userId, roles: nextRoles, active: true, revision: 1, displayName: "" }, openIssueCount: 0, pendingApprovalCount: 0 });
          }
          continue;
        }
        if (!target?.member.active) return fail(method, 404, "MEMBER_NOT_FOUND", "The user is not an active member (mock).", false, { userId: change.userId });
        const handover = change.handoverUserId === undefined ? undefined : rows.find((r) => r.member.userId === change.handoverUserId);
        if (change.handoverUserId !== undefined && (!handover?.member.active || handover.member.userId === change.userId)) {
          return invalid(index, "handoverUserId", "handoverUserId must name another active member");
        }
        const leavesManager = change.action === "REMOVE" || (roles !== undefined && !roles.includes("PROJECT_MANAGER"));
        if (leavesManager && target.member.roles.includes("PROJECT_MANAGER")) {
          if (activeManagers().every((r) => r === target)) {
            return fail(method, 409, "LAST_PROJECT_MANAGER", "The last project manager cannot be removed or demoted (mock).", false, { userId: change.userId });
          }
        }
        if (change.action === "REMOVE") {
          if (target.openIssueCount + target.pendingApprovalCount > 0 && !handover) {
            return fail(method, 409, "MEMBER_HAS_OPEN_WORK", "The member still holds open work; hand it over first (mock).", false, {
              userId: change.userId,
              openIssueCount: target.openIssueCount,
              pendingApprovalCount: target.pendingApprovalCount,
            });
          }
          if (handover) {
            handover.openIssueCount += target.openIssueCount;
            handover.pendingApprovalCount += target.pendingApprovalCount;
          }
          Object.assign(target, { openIssueCount: 0, pendingApprovalCount: 0 });
          Object.assign(target.member, { active: false, revision: target.member.revision + 1 });
        } else {
          if (roles) target.member.roles = roles;
          target.member.revision += 1;
        }
      }
      rows.sort((a, b) => (a.member.userId < b.member.userId ? -1 : 1));
      roster.rows = rows;
      roster.revision += 1;
      return ok(
        method,
        { revision: roster.revision, members: rows.map((r) => ({ ...r.member, roles: [...r.member.roles] })) },
        { etag: membersEtag(projectId, roster.revision) },
      );
    });
  };

  const exportAsset = async (_payload: Parameters<BridgeApi["assets"]["export"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"assets.export">> => {
    const method = "assets.export";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "assets.export");
    if (denied) return denied;
    return ok(method, { cancelled: false, saved: true });
  };

  const shouldReject = (): boolean => options.rejectUploads?.() === true;
  const shouldFail = (): boolean => options.scanFails?.() === true;
  const uploadSeq = { n: 0 };
  /** sourceRevisionId -> terminal state chosen at finalize; the mock scan is instant. */
  const sources = new Map<string, "READY" | "REJECTED">();
  /** assetId -> source chosen at finalize, used by the current document revision. */
  const assetSources = new Map<string, { sourceRevisionId: string; state: "READY" | "REJECTED" }>();
  let createdRevisionCount = 0;
  type ScanJob = { state: BridgeResult<"shared.getJob">["state"]; revision: number; sourceRevisionId: string; polls: number; progress: number; fails: boolean };
  /** jobId -> scan job created by finalizeUpload; unknown jobs report SUCCEEDED. */
  const scanJobs = new Map<string, ScanJob>();
  const scanPolls = options.scanPolls ?? 3;
  const jobEtag = (jobId: string, job: ScanJob): string => `W/"${jobId}-${job.revision}"`;
  const jobBody = (jobId: string, job: ScanJob): BridgeResult<"shared.getJob"> => ({
    jobId,
    state: job.state,
    progress: job.progress,
    correlationId: randomUUID(),
    ...(job.state === "FAILED"
      ? { error: { code: "JOB_RETRY_EXHAUSTED", message: "The source scan failed after bounded retries (mock).", correlationId: randomUUID(), retryable: false } }
      : {}),
  });
  const rejectSource = (sourceRevisionId: string): void => {
    sources.set(sourceRevisionId, "REJECTED");
    // createDocumentRevision reads the asset's own copy of the source state.
    for (const source of assetSources.values()) {
      if (source.sourceRevisionId === sourceRevisionId) source.state = "REJECTED";
    }
  };

  /** handleId -> image the user chose for issue evidence; the File stays in memory, never its bytes over the bridge. */
  const pickedFiles = new Map<string, { projectId: string; file: File }>();
  /** sourceRevisionId -> blob: URL painted for it; revoked by events.disposeAll. */
  const blobUrls = new Map<string, string>();
  const sha256Of = async (file: File): Promise<string> => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  };

  const pickAsset = async (payload: Parameters<BridgeApi["assets"]["pick"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"assets.pick">> => {
    const method = "assets.pick";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    uploadSeq.n += 1;
    if (payload.purpose === "ISSUE_EVIDENCE") {
      const file = await (options.pickImageFile ?? pickImageFromPage)();
      if (file === null) return ok(method, { cancelled: true, file: null });
      const handleId = `mock-handle-${uploadSeq.n}`;
      pickedFiles.set(handleId, { projectId: payload.projectId, file });
      return ok(method, { cancelled: false, file: { handleId, name: file.name, mimeType: file.type, sizeBytes: file.size } });
    }
    return ok(method, {
      cancelled: false,
      file: { handleId: `mock-handle-${uploadSeq.n}`, name: "mock.pdf", mimeType: "application/pdf", sizeBytes: 1024 },
    });
  };

  const uploadAsset = async (payload: Parameters<BridgeApi["assets"]["upload"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"assets.upload">> => {
    const method = "assets.upload";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const picked = pickedFiles.get(payload.handleId);
    if (picked !== undefined) {
      if (picked.projectId !== payload.projectId || payload.purpose !== "ISSUE_EVIDENCE") return fail(method, 404, "NOT_FOUND", "Unknown file handle (mock).");
      if (picked.file.type !== "image/png" && picked.file.type !== "image/jpeg") {
        return fail(method, 422, "VALIDATION_FAILED", "Issue evidence must be a png or jpeg image (mock).");
      }
      uploadSeq.n += 1;
      const uploadId = mockUuid(0xf1000000, uploadSeq.n);
      const sha256 = await sha256Of(picked.file);
      evidenceUploads.set(uploadId, { projectId: payload.projectId, sha256, sizeBytes: picked.file.size, state: "PENDING", file: picked.file });
      return ok(method, { uploadId, sha256, sizeBytes: picked.file.size });
    }
    return ok(method, { uploadId: mockUuid(0xf1000000, uploadSeq.n), sha256: "0".repeat(64), sizeBytes: 1024 });
  };

  const finalizeUpload = async (payload: Payload<"finalizeUpload">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.finalizeUpload">> => {
    const method = "shared.finalizeUpload";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      const evidence = evidenceUploads.get(payload.path.uploadId);
      if (evidence !== undefined) {
        // Mirrors backend finalize_upload: another project's upload is 404, a size or hash that differs from the recorded upload is a 409 and fails the upload.
        if (evidence.projectId !== payload.path.projectId) return fail(method, 404, "NOT_FOUND", "Unknown upload (mock).");
        if (evidence.state === "FAILED") return fail(method, 409, "UPLOAD_FAILED", "Upload failed (mock).");
        if (evidence.state === "FINALIZED") return fail(method, 409, "UPLOAD_ALREADY_FINALIZED", "Upload already finalized (mock).");
        let field: "sizeBytes" | "sha256" | undefined;
        if (payload.body.sizeBytes !== evidence.sizeBytes) field = "sizeBytes";
        else if (payload.body.sha256 !== evidence.sha256) field = "sha256";
        if (field !== undefined) {
          // Keep the owner and terminal state so retries cannot enter the legacy upload fallback.
          evidence.state = "FAILED";
          return fail(method, 409, "UPLOAD_CHECKSUM_MISMATCH", "UPLOAD_CHECKSUM_MISMATCH", false, { field });
        }
      }
      const terminal = shouldReject() ? "REJECTED" : "READY";
      // An ISSUE_EVIDENCE upload is answered QUARANTINED until its scan job finishes (the job decides READY below).
      const state: BridgeResult<"shared.finalizeUpload">["state"] = evidence !== undefined && terminal === "READY" ? "QUARANTINED" : terminal;
      const sourceRevisionId = mockUuid(0xf2000000, sources.size + 1);
      sources.set(sourceRevisionId, terminal);
      if (evidence !== undefined) {
        evidenceRevisions.set(sourceRevisionId, { projectId: evidence.projectId, sha256: evidence.sha256, sizeBytes: evidence.sizeBytes, ...(evidence.file === undefined ? {} : { file: evidence.file }) });
        evidence.state = "FINALIZED";
      }
      assetSources.set(mockUuid(0xf3000000, sources.size), { sourceRevisionId, state: terminal });
      const jobId = mockUuid(0xf4000000, sources.size);
      // A rejected upload keeps today's instant verdict: its job is already finished.
      scanJobs.set(jobId, terminal === "REJECTED"
        ? { state: "SUCCEEDED", revision: 1, sourceRevisionId, polls: 0, progress: 1, fails: false }
        : { state: "RUNNING", revision: 1, sourceRevisionId, polls: 0, progress: 0, fails: shouldFail() });
      return ok(method, {
        assetId: mockUuid(0xf3000000, sources.size),
        sourceRevisionId,
        sha256: evidence?.sha256 ?? payload.body.sha256,
        state,
        jobId,
      }, { statusCode: 202 });
    });
  };

  type MockViewpoint = BridgeResult<"shared.getViewpoint">;
  type ViewpointTarget = NonNullable<MockViewpoint["target"]>;
  /** The one fixed in-memory PNG every mock capture returns: a decodable 1x1 picture. */
  const MOCK_PNG = Uint8Array.from(atob(MOCK_PNG_BASE64), (c) => c.charCodeAt(0));
  type MockImage = { sha256: string; sizeBytes: number };
  let mockImage: Promise<MockImage> | undefined;
  /** The real SHA-256 and size of MOCK_PNG, computed once. Every mock method that reports image metadata uses the recorded values. */
  const recordedImage = (): Promise<MockImage> => {
    mockImage ??= globalThis.crypto.subtle.digest("SHA-256", MOCK_PNG).then((digest) => ({
      sha256: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
      sizeBytes: MOCK_PNG.byteLength,
    }));
    return mockImage;
  };
  /** localId -> capture made by local.captureViewpoint, with the image it recorded. */
  const captures = new Map<string, { projectId: string; target: ViewpointTarget; capturedAt: string; image: MockImage }>();
  /** projectId -> bindings the mock has seen in a capture; only these bind a viewpoint or an issue. */
  const bindingsByProject = new Map<string, Set<string>>();
  /** uploadId -> upload begun by assets.uploadViewpointImage; finalize turns it into an ISSUE_EVIDENCE asset. */
  const evidenceUploads = new Map<string, { projectId: string; sha256: string; sizeBytes: number; state: "PENDING" | "FAILED" | "FINALIZED"; file?: File }>();
  /** sourceRevisionId -> sha256 of an ISSUE_EVIDENCE revision created by finalize. */
  const evidenceRevisions = new Map<string, { projectId: string; sha256: string; sizeBytes: number; file?: File }>();
  /** Server viewpoints by id; never updated or deleted. */
  const viewpoints = new Map<string, { projectId: string; viewpoint: MockViewpoint }>();
  /** Server viewpoint ids whose image the mock has already reported as not ready once. */
  const imageNotReadyServed = new Set<string>();
  let captureCount = 0;
  let viewpointCount = 0;
  let focusCount = 0;

  const captureViewpoint = async (payload: Parameters<BridgeApi["local"]["captureViewpoint"]>[0], options?: BridgeCallOptions): Promise<BridgeResponse<"local.captureViewpoint">> => {
    const method = "local.captureViewpoint";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { projectId } = payload.path;
    const image = await recordedImage();
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      if (!issuesByProject.has(projectId)) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
      captureCount += 1;
      const id = mockUuid(0xf6000000, captureCount);
      const target: ViewpointTarget = {
        context: payload.body.expectedContext,
        viewUniqueId: payload.body.viewUniqueId,
        elementUniqueIds: [...payload.body.scope.elementRefs],
      };
      const capturedAt = new Date().toISOString();
      captures.set(id, { projectId, target, capturedAt, image });
      const known = bindingsByProject.get(projectId) ?? new Set<string>();
      known.add(target.context.bindingId);
      bindingsByProject.set(projectId, known);
      return ok(method, {
        id,
        imageRevisionId: mockUuid(0xf7000000, captureCount),
        imageSha256: image.sha256,
        capturedAt,
        sourceKind: "REVIT_CAPTURE",
        target,
      });
    });
  };

  const uploadViewpointImage = async (payload: Parameters<BridgeApi["assets"]["uploadViewpointImage"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"assets.uploadViewpointImage">> => {
    const method = "assets.uploadViewpointImage";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const capture = captures.get(payload.viewpointId);
    if (capture?.projectId !== payload.projectId) return fail(method, 404, "NOT_FOUND", "Unknown capture (mock).");
    uploadSeq.n += 1;
    const uploadId = mockUuid(0xf1000000, uploadSeq.n);
    const { image } = capture;
    evidenceUploads.set(uploadId, { projectId: payload.projectId, sha256: image.sha256, sizeBytes: image.sizeBytes, state: "PENDING" });
    return ok(method, { uploadId, sha256: image.sha256, sizeBytes: image.sizeBytes });
  };

  const createViewpoint = async (payload: Payload<"createViewpoint">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.createViewpoint">> => {
    const method = "shared.createViewpoint";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { projectId } = payload.path;
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      if (!issuesByProject.has(projectId)) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
      const { imageRevisionId, imageSha256, capturedAt, sourceKind, target } = payload.body;
      const image = evidenceRevisions.get(imageRevisionId);
      // A QUARANTINED or PROCESSING revision is accepted; a REJECTED one, another project's, or a different hash is not.
      if (image?.projectId !== projectId || sources.get(imageRevisionId) === "REJECTED" || image.sha256 !== imageSha256) {
        return fail(method, 422, "VIEWPOINT_IMAGE_INVALID", "The image revision is unknown, rejected or does not match the hash (mock).", false, undefined, [
          { path: "/body/imageRevisionId", code: "invalid", message: "The image revision cannot back a viewpoint." },
        ]);
      }
      if (!bindingsByProject.get(projectId)?.has(target.context.bindingId)) {
        return fail(method, 422, "VIEWPOINT_BINDING_INVALID", "The binding is not a binding of this project (mock).", false, undefined, [
          { path: "/body/target/context/bindingId", code: "invalid", message: "Unknown binding." },
        ]);
      }
      viewpointCount += 1;
      const viewpoint: MockViewpoint = { id: mockUuid(0xf5000000, viewpointCount), imageRevisionId, imageSha256, capturedAt, sourceKind, target };
      viewpoints.set(viewpoint.id, { projectId, viewpoint });
      return ok(method, { ...viewpoint }, { statusCode: 201 });
    });
  };

  const getViewpoint = async (payload: Payload<"getViewpoint">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getViewpoint">> => {
    const method = "shared.getViewpoint";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const stored = viewpoints.get(payload.path.viewpointId);
    if (stored?.projectId !== payload.path.projectId) return fail(method, 404, "NOT_FOUND", "Unknown viewpoint (mock).");
    return ok(method, { ...stored.viewpoint });
  };

  const focusServerViewpoint = async (payload: Parameters<BridgeApi["desktop"]["focusServerViewpoint"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"desktop.focusServerViewpoint">> => {
    const method = "desktop.focusServerViewpoint";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    // The payload schema lives inside the command envelope, so wrap it with placeholder ids to validate it.
    const checked = validate("desktop-command", {
      bridgeVersion: 1,
      requestId: mockUuid(0xf9000000, 1),
      rendererSessionId: mockUuid(0xf9000000, 2),
      method,
      timeoutMs: 60000,
      payload,
    });
    if (!checked.ok) return fail(method, 400, "INVALID_REQUEST", "The focus payload is invalid (mock).", false, undefined, checked.errors);
    const stored = viewpoints.get(payload.viewpointId);
    if (stored?.projectId !== payload.projectId) return fail(method, 404, "NOT_FOUND", "Unknown viewpoint (mock).");
    const { target } = stored.viewpoint;
    if (!target) return fail(method, 400, "SCOPE_UNSUPPORTED", "The viewpoint has no target (mock).");
    if (target.context.bindingId !== payload.expectedContext.bindingId) {
      return fail(method, 409, "CONTEXT_MISMATCH", "Revit context does not match (mock).");
    }
    focusCount += 1;
    return ok(method, {
      operationId: mockUuid(0xf8000000, focusCount),
      state: "APPLIED",
      actualContext: { ...payload.expectedContext },
      actualViewUniqueId: target.viewUniqueId,
      selectedUniqueIds: [...target.elementUniqueIds],
      // A real cross-machine focus always differs in sessionId.
      warnings: ["MODEL_CHANGED_SINCE_CAPTURE"],
    });
  };

  /** A `blob:` URL that paints MOCK_PNG when `blobImageUrls` is on and the page has URL.createObjectURL; else the app:// transport (verify painting in the packaged app). */
  const viewpointImageUrl = (viewpointId: string, key = viewpointId): string => {
    if (options.blobImageUrls === true && typeof URL.createObjectURL === "function") {
      let url = blobUrls.get(key);
      if (url === undefined) {
        url = URL.createObjectURL(new Blob([MOCK_PNG], { type: "image/png" }));
        blobUrls.set(key, url);
      }
      return url;
    }
    return `app://mach-bim/__viewpoint-image/${viewpointId}`;
  };

  const getViewpointImage = async (payload: Parameters<BridgeApi["assets"]["getViewpointImage"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"assets.getViewpointImage">> => {
    const method = "assets.getViewpointImage";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const stored = viewpoints.get(payload.viewpointId);
    if (stored?.projectId !== payload.projectId) return fail(method, 404, "NOT_FOUND", "Unknown viewpoint (mock).");
    // Dev aid, not a contract: the first call per viewpoint reports SOURCE_NOT_READY (the scan is still running) so the reload path can be seen.
    if (!imageNotReadyServed.has(payload.viewpointId)) {
      imageNotReadyServed.add(payload.viewpointId);
      return fail(method, 409, "SOURCE_NOT_READY", "The image is still being scanned (mock).", true);
    }
    const recorded = evidenceRevisions.get(stored.viewpoint.imageRevisionId);
    if (recorded === undefined) return fail(method, 404, "NOT_FOUND", "Unknown image (mock).");
    return ok(method, {
      viewpointId: payload.viewpointId,
      mediaType: "image/png",
      sha256: recorded.sha256,
      byteLength: recorded.sizeBytes,
      imageUrl: viewpointImageUrl(payload.viewpointId),
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
  };

  const getIssueEvidenceImage = async (payload: Parameters<BridgeApi["assets"]["getIssueEvidenceImage"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"assets.getIssueEvidenceImage">> => {
    const method = "assets.getIssueEvidenceImage";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const revision = evidenceRevisions.get(payload.sourceRevisionId);
    if (findIssue(payload.projectId, payload.issueId) === undefined || revision?.projectId !== payload.projectId) {
      return fail(method, 404, "NOT_FOUND", "Unknown issue or image (mock).");
    }
    let imageUrl = `app://mach-bim/__viewpoint-image/${payload.sourceRevisionId}`;
    if (options.blobImageUrls === true && typeof URL.createObjectURL === "function") {
      let url = blobUrls.get(payload.sourceRevisionId);
      if (url === undefined) {
        url = URL.createObjectURL(revision.file ?? new Blob([MOCK_PNG], { type: "image/png" }));
        blobUrls.set(payload.sourceRevisionId, url);
      }
      imageUrl = url;
    }
    return ok(method, {
      sourceRevisionId: payload.sourceRevisionId,
      mediaType: revision.file?.type === "image/jpeg" ? "image/jpeg" : "image/png",
      sha256: revision.sha256,
      byteLength: revision.sizeBytes,
      imageUrl,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
  };

  const localGetViewpointImage = async (payload: Parameters<BridgeApi["local"]["getViewpointImage"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"local.getViewpointImage">> => {
    const method = "local.getViewpointImage";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { projectId, viewpointId } = payload.path;
    const capture = captures.get(viewpointId);
    if (capture?.projectId !== projectId) return fail(method, 404, "NOT_FOUND", "Unknown capture (mock).");
    return ok(method, {
      viewpointId,
      mediaType: "image/png",
      sha256: capture.image.sha256,
      byteLength: capture.image.sizeBytes,
      imageUrl: viewpointImageUrl(viewpointId, `local-${viewpointId}`),
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
  };

  const MOCK_LOCAL_CAPABILITIES = ["agent.ping", "snapshot.read", "viewpoint.capture", "viewpoint.focus"];
  const localContextResult = (): BridgeResult<"local.localContext"> => ({
    contractVersion: "2.1",
    deviceId: MOCK_REVIT.deviceId,
    state: "READY",
    contexts: [{ ...MOCK_REVIT.context }],
    capabilities: [...MOCK_LOCAL_CAPABILITIES],
    checkedAt: new Date().toISOString(),
    workerBuildHash: MOCK_AGENT_BUILD_HASH,
    expectedAdapterBuildHash: MOCK_AGENT_BUILD_HASH,
    adapterBuildHash: MOCK_AGENT_BUILD_HASH,
    adapterContractVersion: "2.1",
    processId: 4242,
  });
  const localHandshake = async (payload: Parameters<BridgeApi["local"]["localHandshake"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"local.localHandshake">> => {
    const method = "local.localHandshake";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { expectedAdapterBuildHash, adapterContractVersion } = payload.body;
    return ok(method, { ...localContextResult(), expectedAdapterBuildHash, adapterBuildHash: expectedAdapterBuildHash, adapterContractVersion });
  };
  const localContext = async (_payload: Parameters<BridgeApi["local"]["localContext"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"local.localContext">> => {
    const method = "local.localContext";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return ok(method, localContextResult());
  };

  // The fake Revit has the seeded model open, so "Kiểm tra mô hình" can pick it and capture or snapshot.
  const listOpenDocuments = async (_payload: Parameters<BridgeApi["local"]["listOpenDocuments"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"local.listOpenDocuments">> => {
    const method = "local.listOpenDocuments";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { sessionId, documentKey, epoch } = MOCK_REVIT.context;
    return ok(method, {
      deviceId: MOCK_REVIT.deviceId,
      items: [{
        sessionId, revitMajor: 2025, documentKey, identityKind: "STANDALONE", displayName: "Công trình mẫu", epoch, active: true,
        activeView: { uniqueId: MOCK_REVIT.viewUniqueId, name: "{3D}", viewType: "ThreeD" },
      }],
    });
  };

  const getJob = async (payload: Payload<"getJob">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getJob">> => {
    const method = "shared.getJob";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { jobId } = payload.path;
    const checkRun = checkRuns.get(jobId);
    if (checkRun !== undefined) {
      if (checkRun.projectId !== payload.path.projectId) return fail(method, 404, "NOT_FOUND", "Unknown job (mock).");
      advanceCheck(checkRun);
      return ok(method, checkJobBody(checkRun), { etag: runEtag(checkRun) });
    }
    const job = scanJobs.get(jobId);
    if (job === undefined) return ok(method, { jobId, state: "SUCCEEDED", progress: 1, correlationId: randomUUID() });
    if (job.state === "RUNNING" || job.state === "QUEUED") {
      if (job.polls >= scanPolls) {
        // A passing scan only moves the job (the source was recorded READY at finalize); a failing one also rejects the source.
        job.state = job.fails ? "FAILED" : "SUCCEEDED";
        job.progress = job.fails ? job.progress : 1;
        job.revision += 1;
        if (job.fails) rejectSource(job.sourceRevisionId);
      } else {
        job.polls += 1;
        job.progress = Math.min(0.9, job.polls / (scanPolls + 1));
      }
    }
    return ok(method, jobBody(jobId, job), { etag: jobEtag(jobId, job) });
  };

  const cancelJob = async (payload: Payload<"cancelJob">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.cancelJob">> => {
    const method = "shared.cancelJob";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const { jobId } = payload.path;
      const checkRun = checkRuns.get(jobId);
      if (checkRun !== undefined) {
        if (checkRun.projectId !== payload.path.projectId) return fail(method, 404, "NOT_FOUND", "Unknown job (mock).");
        return cancelCheck(method, checkRun, payload.header?.["If-Match"]);
      }
      const job = scanJobs.get(jobId);
      if (job === undefined) return fail(method, 404, "NOT_FOUND", "Unknown job (mock).");
      const sent = payload.header?.["If-Match"];
      if (sent === undefined || sent === "") return fail(method, 428, "PRECONDITION_REQUIRED", "If-Match is required (mock).");
      if (sent !== jobEtag(jobId, job)) {
        return fail(method, 409, "PRECONDITION_FAILED_STALE", "The job changed; reload it (mock).", false, { currentRevision: job.revision });
      }
      if (job.state === "CANCEL_REQUESTED") return ok(method, jobBody(jobId, job), { statusCode: 202, etag: jobEtag(jobId, job) });
      if (job.state !== "RUNNING" && job.state !== "QUEUED") {
        return fail(method, 409, "JOB_ALREADY_TERMINAL", "The job already finished (mock).", false, { job: jobBody(jobId, job) });
      }
      job.state = "CANCELLED";
      job.revision += 1;
      rejectSource(job.sourceRevisionId);
      return ok(method, jobBody(jobId, job), { statusCode: 202, etag: jobEtag(jobId, job) });
    });
  };

  const getDocumentPages = async (payload: Payload<"getDocumentPages">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getDocumentPages">> => {
    const method = "shared.getDocumentPages";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { projectId, revisionId } = payload.path;
    const docs = documentsByProject.get(projectId);
    if (!docs) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const id = revisionId.toLowerCase();
    const document = docs.find((d) => d.currentRevisionId.toLowerCase() === id || d.sourceRevisionId.toLowerCase() === id);
    if (document === undefined) return fail(method, 404, "NOT_FOUND", "Unknown document revision (mock).");
    if (document.state !== "READY") return fail(method, 409, "SOURCE_NOT_READY", "The revision is not ready (mock).", false, { state: document.state });
    if (!PDF_DOCUMENT_KINDS.includes(document.kind)) return ok(method, { documentRevisionId: revisionId, pages: [] });
    const count = Math.max(document.pageCount ?? 4, 4);
    const pages = Array.from({ length: count }, (_, k) => ({
      pageIndex: k + 1,
      width: 595,
      height: 842,
      rotation: k === 1 ? (90 as const) : (0 as const),
      state: k === 2 ? ("NOT_EVALUATED" as const) : ("READY" as const),
    }));
    return ok(method, { documentRevisionId: revisionId, pages });
  };

  const createDocument = async (payload: Payload<"createDocument">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.createDocument">> => {
    const method = "shared.createDocument";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      const { projectId } = payload.path;
      const docs = documentsByProject.get(projectId);
      if (!docs) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
      const { body } = payload;
      const state = sources.get(body.sourceRevisionId);
      if (state === undefined) return fail(method, 404, "NOT_FOUND", "Unknown source (mock).");
      if (state === "REJECTED") return fail(method, 409, "SOURCE_NOT_READY", "The source was rejected (mock).", false, { state });
      if (docs.some((d) => d.code === body.code)) {
        return fail(method, 409, "DOCUMENT_CODE_CONFLICT", "A document with this code already exists (mock).");
      }
      const document: MockDocument = {
        id: mockUuid(0xf5000000, docs.length + 1),
        projectId,
        code: body.code,
        name: body.name,
        kind: body.kind,
        sourceRevisionId: body.sourceRevisionId,
        currentRevisionId: body.sourceRevisionId,
        calcRunId: body.calcRunId,
        ownerId: body.ownerId,
        revision: 1,
        state: "READY",
      };
      documentsByProject.set(projectId, [document, ...docs]);
      revisionLabels.set(document.id, new Set(["1"]));
      return ok(method, { ...document }, { statusCode: 201 });
    });
  };

  const createDocumentRevision = async (payload: Payload<"createDocumentRevision">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.createDocumentRevision">> => {
    const method = "shared.createDocumentRevision";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const { projectId } = payload.path;
      const docs = documentsByProject.get(projectId);
      if (!docs) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
      const { body } = payload;
      const index = docs.findIndex((d) => d.id === body.documentId);
      const current = docs[index];
      if (current === undefined) return fail(method, 404, "NOT_FOUND", "Unknown document (mock).");
      const sent = payload.header?.["If-Match"];
      if (sent === undefined || sent === "") return fail(method, 428, "PRECONDITION_REQUIRED", "If-Match is required (mock).");
      if (sent !== documentEtag(current)) {
        return fail(method, 409, "PRECONDITION_FAILED_STALE", "The document changed (mock).", false, { currentRevisionId: current.currentRevisionId });
      }
      const label = body.revisionLabel.trim();
      if (label === "") return fail(method, 422, "VALIDATION_FAILED", "revisionLabel is required (mock).");
      const source = assetSources.get(body.assetId);
      if (source === undefined) return fail(method, 404, "NOT_FOUND", "Unknown asset (mock).");
      const { state, sourceRevisionId } = source;
      if (state === "REJECTED") return fail(method, 409, "SOURCE_NOT_READY", "The source was rejected (mock).", false, { state });
      const labels = revisionLabels.get(current.id) ?? new Set<string>();
      if (labels.has(label)) return fail(method, 409, "DOCUMENT_REVISION_LABEL_CONFLICT", "A revision with this label already exists (mock).");
      labels.add(label);
      revisionLabels.set(current.id, labels);
      const revisionId = mockUuid(0xf6000000, ++createdRevisionCount);
      const next: MockDocument = { ...current, currentRevisionId: revisionId, sourceRevisionId, state, revision: current.revision + 1 };
      delete next.pageCount;
      documentsByProject.set(projectId, docs.map((d, i) => (i === index ? next : d)));
      return ok(method, { id: revisionId, assetId: body.assetId, revisionLabel: label, sha256: body.sha256 ?? null, state: "READY", createdAt: new Date().toISOString() }, { statusCode: 201 });
    });
  };

  const listDevices = async (payload: Payload<"listDevices">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listDevices">> => {
    const method = "shared.listDevices";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "listDevices");
    if (denied) return denied;
    const query: Query = payload.query ?? {};
    const rows = devices
      .filter((d) => !query["status"] || d.status === query["status"])
      .filter((d) => !query["userId"] || d.userId === query["userId"]);
    const result = keysetPage(rows, query, (device) => device.deviceId);
    return result ? ok(method, result) : invalidCursor(method);
  };

  const revokeDevice = async (payload: Payload<"revokeDevice">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.revokeDevice">> => {
    const method = "shared.revokeDevice";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, payload, () => {
      const index = devices.findIndex((d) => d.deviceId === payload.path.deviceId);
      const found = devices[index];
      if (!found) return fail(method, 404, "NOT_FOUND", "Unknown device (mock).");
      // Idempotent: REVOKED is terminal, so revoking again returns the same row.
      const revoked = { ...found, status: "REVOKED" as const };
      devices = devices.map((d, i) => (i === index ? revoked : d));
      return ok(method, { ...revoked });
    });
  };

  const configEtag = (config: MockConfigVersion): string => `W/"config-${config.projectId}-${config.sequence}"`;

  /** The head version; a project created at runtime starts at the tenant defaults. */
  const currentConfig = (projectId: string): MockConfigVersion | undefined => {
    const known = configByProject.get(projectId);
    if (known) return known;
    if (!projects.some((r) => r.project.id === projectId)) return undefined;
    const values = resolveConfig(new Map());
    const initial: MockConfigVersion = {
      id: mockUuid(0xf7000000, ++initialConfigCount),
      projectId,
      sequence: 1,
      effectiveHash: mockEffectiveHash(values),
      state: "APPROVED",
      values,
    };
    configByProject.set(projectId, initial);
    return initial;
  };

  const configValueProblem = (key: string, value: MockConfigValue): string | null => {
    if (key === "rounding.mode") {
      if (typeof value !== "string") return "type";
      return value === "HALF_UP" || value === "HALF_EVEN" ? null : "enum";
    }
    if (typeof value !== "number" || !Number.isInteger(value)) return "type";
    if (value < 0) return "minimum";
    return value > 6 ? "maximum" : null;
  };

  const getConfigVersion = async (payload: Payload<"getConfigVersion">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getConfigVersion">> => {
    const method = "shared.getConfigVersion";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const config = currentConfig(payload.path.projectId);
    if (!config) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    return ok(method, { ...config, values: config.values.map((v) => ({ ...v })) }, { etag: configEtag(config) });
  };

  const publishProjectConfig = async (payload: Payload<"publishProjectConfig">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.publishProjectConfig">> => {
    const method = "shared.publishProjectConfig";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const head = currentConfig(payload.path.projectId);
      if (!head) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
      const sent = payload.header?.["If-Match"];
      if (sent === undefined || sent === "") return fail(method, 428, "PRECONDITION_REQUIRED", "If-Match is required (mock).");
      if (sent !== configEtag(head)) {
        return fail(method, 409, "PRECONDITION_FAILED_STALE", "The config changed; reload it (mock).", false, { currentSequence: head.sequence });
      }
      const { baseVersionId, values: changes, reason } = payload.body;
      if (baseVersionId === null || baseVersionId.toLowerCase() !== head.id) {
        return fail(method, 409, "CONFIG_BASE_MISMATCH", "baseVersionId is not the current version (mock).");
      }
      const problems: { path: string; code: string; message: string }[] = [];
      const seen = new Set<string>();
      changes.forEach((change, i) => {
        const problem = (path: string, code: string) => problems.push({ path, code, message: `${code} (mock)` });
        if (seen.has(change.key)) problem(`/values/${i}/key`, "invalid");
        seen.add(change.key);
        if (change.unit !== undefined) problem(`/values/${i}/unit`, "additionalProperties");
        if (!Object.hasOwn(CONFIG_DEFAULTS, change.key)) return problem(`/values/${i}/key`, "additionalProperties");
        const code = change.value === null ? null : configValueProblem(change.key, change.value);
        if (code !== null) problem(`/values/${i}/value`, code);
      });
      if (reason.trim() === "") problems.push({ path: "/reason", code: "minLength", message: "minLength (mock)" });
      if (problems.length > 0) return fail(method, 422, "VALIDATION_FAILED", "The config body is invalid (mock).", false, undefined, problems);
      // Patch: null drops the override (tenant default); anything else sets it.
      const overrides = new Map<string, MockConfigValue>(head.values.filter((v) => v.origin === "PROJECT_OVERRIDE").map((v) => [v.key, v.value]));
      for (const { key, value } of changes) {
        if (value === null) overrides.delete(key);
        else overrides.set(key, value);
      }
      const values = resolveConfig(overrides);
      const effectiveHash = mockEffectiveHash(values);
      if (effectiveHash === head.effectiveHash) return fail(method, 409, "CONFIG_UNCHANGED", "The config is unchanged (mock).");
      publishedConfigCount += 1;
      const next: MockConfigVersion = {
        ...head,
        id: mockUuid(0xf8000000, publishedConfigCount),
        sequence: head.sequence + 1,
        effectiveHash,
        values,
      };
      configByProject.set(head.projectId, next);
      return ok(method, { ...next, values: values.map((v) => ({ ...v })) }, { statusCode: 201, etag: configEtag(next) });
    });
  };

  const basisEtag = (row: MockBasisVersion): string => `W/"basis-version-${row.id}-${row.revision}"`;
  const publicBasis = (row: MockBasisVersion): MockBasisVersion => ({ ...row, sourceRevisionIds: [...row.sourceRevisionIds] });

  const listBasisVersions = async (payload: Payload<"listBasisVersions">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listBasisVersions">> => {
    const method = "shared.listBasisVersions";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const rows = basisByProject.get(payload.path.projectId);
    if (!rows) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const query: Query = payload.query ?? {};
    const rejected = badLimit(method, query);
    if (rejected) return rejected;
    const ordered = [...rows].sort((a, b) => b.sequence - a.sequence);
    const result = keysetPage(ordered, query, (row) => row.id);
    return result ? ok(method, { items: result.items.map(publicBasis), nextCursor: result.nextCursor }) : invalidCursor(method);
  };

  const createBasisVersion = async (payload: Payload<"createBasisVersion">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.createBasisVersion">> => {
    const method = "shared.createBasisVersion";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      const checked = validate("basis-version-create", payload.body);
      if (!checked.ok) {
        return fail(method, 422, "VALIDATION_FAILED", "The basis body is invalid (mock).", false, undefined, checked.errors);
      }
      const projectId = payload.path.projectId;
      const rows = basisByProject.get(projectId);
      if (!rows) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
      const { sourceRevisionIds, assumptions, effectiveDate } = payload.body;
      const active = new Set(
        (referencesByProject.get(projectId) ?? []).filter((r) => r.state === "APPROVED_ACTIVE").map((r) => r.sourceRevisionId.toLowerCase()),
      );
      const problems: { path: string; code: string; message: string }[] = [];
      const seen = new Set<string>();
      sourceRevisionIds.forEach((source, i) => {
        const id = source.toLowerCase();
        let code: string | null = null;
        if (seen.has(id)) code = "invalid";
        else if (!active.has(id)) code = "sourceNotActive";
        if (code !== null) problems.push({ path: `/sourceRevisionIds/${i}`, code, message: `${code} (mock)` });
        seen.add(id);
      });
      if (problems.length > 0) return fail(method, 422, "VALIDATION_FAILED", "The basis body is invalid (mock).", false, undefined, problems);
      createdBasisCount += 1;
      const row: MockBasisVersion = {
        id: mockUuid(0xf9000000, createdBasisCount),
        projectId,
        sequence: Math.max(0, ...rows.map((r) => r.sequence)) + 1,
        state: "IN_REVIEW",
        sourceRevisionIds: [...sourceRevisionIds],
        assumptions: assumptions ?? null,
        effectiveDate,
        createdBy: MOCK_USER_ID,
        createdAt: new Date().toISOString(),
        revision: 1,
        etag: "",
      };
      row.etag = basisEtag(row);
      rows.push(row);
      return ok(method, publicBasis(row), { statusCode: 201, etag: row.etag });
    });
  };

  const approveBasis = async (payload: Payload<"approveBasis">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.approveBasis">> => {
    const method = "shared.approveBasis";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const sent = payload.header?.["If-Match"];
      if (sent === undefined || sent === "") return fail(method, 428, "PRECONDITION_REQUIRED", "If-Match is required (mock).");
      const checked = validate("approval-decision", payload.body);
      if (!checked.ok) {
        return fail(method, 400, "VALIDATION_FAILED", "The approval body is invalid (mock).", false, undefined, checked.errors);
      }
      const rows = basisByProject.get(payload.path.projectId);
      const row = rows?.find((r) => r.id === payload.path.versionId);
      if (!rows || !row) return fail(method, 404, "NOT_FOUND", "Unknown basis version (mock).");
      if (row.createdBy === MOCK_USER_ID) {
        return fail(method, 403, "FORBIDDEN", "The creator cannot decide this basis (mock).", false, { reason: "DUAL_CONTROL" });
      }
      if (sent !== row.etag) {
        return fail(method, 409, "PRECONDITION_FAILED_STALE", "The basis changed; reload it (mock).", false, { currentRevision: row.revision });
      }
      if (row.state !== "IN_REVIEW") {
        return fail(method, 409, "BASIS_STATE_INVALID", "The basis version is not in review (mock).", false, { state: row.state });
      }
      const { decision, revisionId } = payload.body;
      if (revisionId.toLowerCase() !== row.id) {
        return fail(method, 409, "BASIS_REVISION_MISMATCH", "revisionId is not the basis version (mock).");
      }
      const bump = (target: MockBasisVersion, state: MockBasisVersion["state"]) => {
        target.state = state;
        target.revision += 1;
        target.etag = basisEtag(target);
      };
      if (decision === "APPROVE") {
        for (const previous of rows) if (previous.state === "APPROVED_ACTIVE") bump(previous, "SUPERSEDED");
        bump(row, "APPROVED_ACTIVE");
      } else {
        bump(row, "REJECTED");
      }
      approvalCount += 1;
      return ok(
        method,
        {
          id: mockUuid(0xfa000000, approvalCount),
          resourceId: row.id,
          revisionId: row.id,
          decision,
          actorId: MOCK_USER_ID,
          createdAt: new Date().toISOString(),
        },
        { statusCode: 201, etag: row.etag },
      );
    });
  };

  const referenceEtag = (row: MockReference): string => `W/"${row.id}-${row.revision}"`;
  const bumpReference = (row: MockReference, state: MockReference["state"]): void => {
    row.state = state;
    row.revision += 1;
    row.etag = referenceEtag(row);
  };
  const findReference = (projectId: string, referenceId: string): MockReference | undefined =>
    referencesByProject.get(projectId)?.find((r) => r.id === referenceId);

  const createReference = async (payload: Payload<"createReference">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.createReference">> => {
    const method = "shared.createReference";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, body: payload.body }, () => {
      const project = findProject(payload.path.projectId);
      const rows = referencesByProject.get(payload.path.projectId);
      if (!project || !rows) return unknownProject(method);
      if (project.archived) return archivedProject(method);
      const checked = validate("reference-create", payload.body);
      const problems = checked.ok ? [] : [...checked.errors];
      const body = payload.body;
      for (const field of ["code", "title"] as const) {
        if (typeof body?.[field] === "string" && body[field].trim() === "" && !problems.some((e) => e.path === `/${field}`)) {
          problems.push({ path: `/${field}`, code: "minLength", message: `${field} must not be blank` });
        }
      }
      if (problems.length > 0) return fail(method, 422, "VALIDATION_FAILED", "The reference body is invalid (mock).", false, undefined, problems);
      const sourceId = body.sourceRevisionId.toLowerCase();
      const document = (documentsByProject.get(project.id) ?? []).find((d) => d.sourceRevisionId.toLowerCase() === sourceId);
      if (!document) {
        return fail(method, 422, "SOURCE_NOT_FOUND", "The source revision is not in this project (mock).", false, undefined, [
          { path: "/sourceRevisionId", code: "sourceNotFound", message: "sourceNotFound (mock)" },
        ]);
      }
      if (document.state !== "READY") {
        return fail(method, 409, "SOURCE_NOT_READY", "The source document is not ready (mock).", false, { state: document.state });
      }
      const eligible = membersByProject
        .get(project.id)
        ?.rows.some((m) => m.member.userId === body.ownerId.toLowerCase() && m.member.active && m.member.roles.some((role) => role !== "VIEWER"));
      if (!eligible) {
        return fail(method, 422, "OWNER_NOT_ELIGIBLE", "The owner must be an active non-viewer member (mock).", false, undefined, [
          { path: "/ownerId", code: "ownerNotEligible", message: "ownerNotEligible (mock)" },
        ]);
      }
      const code = body.code.trim();
      if (rows.some((r) => r.code === code && (r.state === "DRAFT" || r.state === "IN_REVIEW"))) {
        return fail(method, 409, "REFERENCE_CODE_CONFLICT", "An open reference already uses this code (mock).");
      }
      createdReferenceCount += 1;
      const row: MockReference = {
        id: mockUuid(0xfb000000, createdReferenceCount),
        projectId: project.id,
        sourceRevisionId: body.sourceRevisionId,
        code,
        title: body.title.trim(),
        category: body.category,
        ...(body.discipline !== undefined ? { discipline: body.discipline } : {}),
        ownerId: body.ownerId,
        ...(body.effectiveDate !== undefined ? { effectiveDate: body.effectiveDate } : {}),
        state: "IN_REVIEW",
        revision: 1,
        etag: "",
      };
      row.etag = referenceEtag(row);
      rows.push(row);
      referenceCreators.set(row.id, MOCK_USER_ID);
      const referenceSources = referenceSourcesByProject.get(project.id) ?? new Map<string, MockDocument["state"]>();
      referenceSources.set(sourceId, document.state);
      referenceSourcesByProject.set(project.id, referenceSources);
      return ok(method, { ...row }, { statusCode: 201, etag: row.etag });
    });
  };

  const approveReference = async (payload: Payload<"approveReference">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.approveReference">> => {
    const method = "shared.approveReference";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const project = findProject(payload.path.projectId);
      if (!project) return unknownProject(method);
      if (project.archived) return archivedProject(method);
      const row = findReference(payload.path.projectId, payload.path.referenceId);
      if (!row) return fail(method, 404, "NOT_FOUND", "Unknown reference (mock).");
      const rejected = checkEtag(method, payload.header, row.etag, row.revision);
      if (rejected) return rejected;
      const checked = validate("approval-decision", payload.body);
      if (!checked.ok) {
        return fail(method, 422, "VALIDATION_FAILED", "The approval body is invalid (mock).", false, undefined, checked.errors);
      }
      if (row.ownerId === MOCK_USER_ID || referenceCreators.get(row.id) === MOCK_USER_ID) {
        return fail(method, 403, "FORBIDDEN", "The owner or creator cannot decide this reference (mock).", false, { reason: "DUAL_CONTROL" });
      }
      if (row.state !== "IN_REVIEW") {
        return fail(method, 409, "REFERENCE_STATE_INVALID", "The reference is not in review (mock).", false, { state: row.state });
      }
      const { decision, revisionId } = payload.body;
      if (revisionId.toLowerCase() !== row.sourceRevisionId.toLowerCase()) {
        return fail(method, 409, "REFERENCE_REVISION_MISMATCH", "revisionId is not the reference source revision (mock).");
      }
      if (decision === "APPROVE") {
        const sourceId = row.sourceRevisionId.toLowerCase();
        const sourceState = (documentsByProject.get(project.id) ?? []).find((d) => d.sourceRevisionId.toLowerCase() === sourceId)?.state
          ?? referenceSourcesByProject.get(project.id)?.get(sourceId);
        if (sourceState !== "READY") {
          return fail(method, 409, "SOURCE_NOT_READY", "The source revision is not ready (mock).", false, { state: sourceState ?? null });
        }
        for (const previous of referencesByProject.get(project.id) ?? []) {
          if (previous.id !== row.id && previous.code === row.code && previous.state === "APPROVED_ACTIVE") bumpReference(previous, "SUPERSEDED");
        }
        bumpReference(row, "APPROVED_ACTIVE");
      } else {
        bumpReference(row, "DRAFT");
      }
      referenceApprovalCount += 1;
      return ok(
        method,
        {
          id: mockUuid(0xfc000000, referenceApprovalCount),
          resourceId: row.id,
          revisionId: row.sourceRevisionId,
          decision,
          actorId: MOCK_USER_ID,
          createdAt: new Date().toISOString(),
        },
        { statusCode: 201, etag: row.etag },
      );
    });
  };

  const archiveReference = async (payload: Payload<"archiveReference">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.archiveReference">> => {
    const method = "shared.archiveReference";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const project = findProject(payload.path.projectId);
      if (!project) return unknownProject(method);
      if (project.archived) return archivedProject(method);
      const row = findReference(payload.path.projectId, payload.path.referenceId);
      if (!row) return fail(method, 404, "NOT_FOUND", "Unknown reference (mock).");
      const checked = validate("archive-command", payload.body);
      if (!checked.ok) {
        return fail(method, 422, "VALIDATION_FAILED", "The archive body is invalid (mock).", false, undefined, checked.errors);
      }
      const rejected = checkEtag(method, payload.header, row.etag, row.revision);
      if (rejected) return rejected;
      if (row.state !== "DRAFT" && row.state !== "IN_REVIEW" && row.state !== "APPROVED_ACTIVE") {
        return fail(method, 409, "REFERENCE_STATE_INVALID", "The reference cannot be archived from this state (mock).", false, { state: row.state });
      }
      bumpReference(row, "ARCHIVED");
      return ok(method, { ...row }, { etag: row.etag });
    });
  };

  type StartSnapshotBody = Parameters<BridgeApi["local"]["startSnapshot"]>[0]["body"];
  type SnapshotElement = BridgeResult<"local.getSnapshotPage">["elements"][number];
  /** Agent snapshot id -> snapshot started by local.startSnapshot; it completes at once, in one page. */
  const agentSnapshots = new Map<string, { projectId: string; body: StartSnapshotBody; elements: SnapshotElement[]; createdAt: string }>();
  /** Server model snapshot id -> project and resource published by desktop.publishSnapshot. */
  const publishedSnapshots = new Map<string, { projectId: string; resource: BridgeResult<"desktop.publishSnapshot"> }>();
  /** Agent snapshot id -> server id, so publishing twice yields the same snapshot. */
  const publishedIds = new Map<string, string>();
  let agentSnapshotCount = 0;

  const startSnapshot = async (payload: Parameters<BridgeApi["local"]["startSnapshot"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"local.startSnapshot">> => {
    const method = "local.startSnapshot";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { projectId } = payload.path;
    if (!issuesByProject.has(projectId)) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const { body } = payload;
    const refs = body.scope.elementRefs.length > 0 ? body.scope.elementRefs : ["mock-element-0001", "mock-element-0002"];
    const elements: SnapshotElement[] = refs.map((uniqueId) => ({
      uniqueId,
      documentKey: body.expectedContext.documentKey,
      linkInstancePath: [],
      parameters: body.fields.map((parameterIdentity) => ({ parameterIdentity, value: `mock ${uniqueId}` })),
    }));
    agentSnapshotCount += 1;
    const snapshotId = mockUuid(0xf2000000, agentSnapshotCount);
    agentSnapshots.set(snapshotId, { projectId, body, elements, createdAt: new Date().toISOString() });
    return ok(method, {
      snapshotId,
      state: "COMPLETE",
      epochStart: body.expectedContext.epoch,
      epochEnd: body.expectedContext.epoch,
      scopeHash: body.scope.scopeHash,
      nextCursor: null,
      elements: elements.map((e) => ({ ...e })),
      coverage: { expected: elements.length, read: elements.length, unsupported: 0, failed: 0 },
    });
  };

  const getSnapshotPage = async (payload: Parameters<BridgeApi["local"]["getSnapshotPage"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"local.getSnapshotPage">> => {
    const method = "local.getSnapshotPage";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const stored = agentSnapshots.get(payload.path.snapshotId);
    if (stored?.projectId !== payload.path.projectId) return fail(method, 404, "NOT_FOUND", "Unknown snapshot (mock).");
    const { body, elements } = stored;
    // One page only: any cursor is past it.
    const page = payload.query?.cursor === undefined ? elements.map((e) => ({ ...e })) : [];
    return ok(method, {
      snapshotId: payload.path.snapshotId,
      state: "COMPLETE",
      epochStart: body.expectedContext.epoch,
      epochEnd: body.expectedContext.epoch,
      scopeHash: body.scope.scopeHash,
      nextCursor: null,
      elements: page,
      coverage: { expected: elements.length, read: elements.length, unsupported: 0, failed: 0 },
    });
  };

  const publishSnapshot = async (payload: Parameters<BridgeApi["desktop"]["publishSnapshot"]>[0], _options?: BridgeCallOptions): Promise<BridgeResponse<"desktop.publishSnapshot">> => {
    const method = "desktop.publishSnapshot";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const stored = agentSnapshots.get(payload.snapshotId);
    if (stored?.projectId !== payload.projectId) return fail(method, 404, "NOT_FOUND", "Unknown snapshot (mock).");
    const forced = options.publishFails?.();
    if (forced === "SNAPSHOT_STALE") return fail(method, 409, forced, "The snapshot is stale (mock).");
    if (forced === "VALIDATION_FAILED") return fail(method, 422, forced, "The snapshot was rejected (mock).");
    if (payload.scope.scopeHash !== stored.body.scope.scopeHash) {
      return fail(method, 422, "VALIDATION_FAILED", "The scope hash does not match the snapshot (mock).", false, undefined, [
        { path: "/scope/scopeHash", code: "invalid", message: "Does not match the snapshot's scope." },
      ]);
    }
    let id = publishedIds.get(payload.snapshotId);
    if (id === undefined) {
      id = mockUuid(0xf3000000, publishedIds.size + 1);
      publishedIds.set(payload.snapshotId, id);
    }
    const existing = publishedSnapshots.get(id);
    if (existing) return ok(method, structuredClone(existing.resource));
    const { body, elements } = stored;
    // Canonical form: one compact JSON line per element, joined by LF (key order is the construction order).
    const lines = elements.map((e) => JSON.stringify({ uniqueId: e.uniqueId, documentKey: e.documentKey, linkInstancePath: e.linkInstancePath, parameters: e.parameters }));
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(lines.join("\n")));
    const resource: BridgeResult<"desktop.publishSnapshot"> = {
      id,
      bindingId: body.expectedContext.bindingId,
      sessionId: body.expectedContext.sessionId,
      documentKey: body.expectedContext.documentKey,
      revitBuild: body.expectedContext.revitBuild,
      epochStart: body.expectedContext.epoch,
      epochEnd: body.expectedContext.epoch,
      scopeHash: body.scope.scopeHash,
      scope: structuredClone(body.scope),
      fields: structuredClone(body.fields),
      state: "COMPLETE",
      coverage: { expected: elements.length, read: elements.length, unsupported: 0, failed: 0 },
      elementCount: elements.length,
      pageCount: 1,
      receivedPages: 1,
      contentSha256: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
      createdAt: stored.createdAt,
      completedAt: stored.createdAt,
      createdBy: MOCK_USER_ID,
    };
    publishedSnapshots.set(id, { projectId: payload.projectId, resource });
    return ok(method, structuredClone(resource));
  };

  const getModelSnapshot = async (payload: Payload<"getModelSnapshot">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getModelSnapshot">> => {
    const method = "shared.getModelSnapshot";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const stored = publishedSnapshots.get(payload.path.snapshotId);
    if (stored?.projectId !== payload.path.projectId) return fail(method, 404, "NOT_FOUND", "Unknown model snapshot (mock).");
    return ok(method, structuredClone(stored.resource));
  };

  const listRulesetVersions = async (_payload: Payload<"listRulesetVersions">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listRulesetVersions">> => {
    const method = "shared.listRulesetVersions";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return ok(method, { items: [structuredClone(rulesetBaseline) as BridgeResult<"shared.listRulesetVersions">["items"][number]], nextCursor: null });
  };


  type CheckFinding = BridgeResult<"shared.listFindings">["items"][number];
  type CheckRunBody = BridgeResult<"shared.getCheckRun">;
  interface MockCheckRun {
    id: string;
    seq: number;
    projectId: string;
    snapshotId: string;
    rulesetVersionId: string;
    scopeHash: string;
    createdAt: string;
    completedAt: string | null;
    state: CheckRunBody["state"];
    revision: number;
    polls: number;
    progress: number;
    fails: boolean;
    snapshotState: "COMPLETE" | "PARTIAL";
    fields: readonly string[];
    snapshotCoverage: { expected: number; read: number; unsupported: number; failed: number };
    elements: SnapshotElement[];
    results: { summaries: NonNullable<CheckRunBody["ruleSummaries"]>; coverage: NonNullable<CheckRunBody["coverage"]>; findings: CheckFinding[]; partial: boolean } | null;
  }
  const checkRuns = new Map<string, MockCheckRun>();
  /** findingId -> run and mock fingerprint (rule_id|rule_version|bindingId|documentKey|elementUniqueId); the fingerprint is never returned. */
  const findingMeta = new Map<string, { runId: string; fingerprint: string; finding: CheckFinding }>();
  const snapshotBinding = (snapshotId: string): string | undefined => publishedSnapshots.get(snapshotId)?.resource.bindingId;
  // Own id ranges: 0xf4000000 is the scan-job base, so a shared base would let a check run shadow a scan job in getJob.
  const CHECK_RUN_ID_BASE = 0xfd000000;
  const FINDING_ID_BASE = 0xfe000000;
  const FINDING_IDS_PER_RUN = 0x100000;
  const runEtag = (run: MockCheckRun): string => `W/"${run.id}-${run.revision}"`;
  const baselineRuleVersionIds = new Map(rulesetBaseline.rules.map((r) => [r.ruleId, r.ruleVersionId]));
  const expectedText = (row: RuleRow): string => {
    switch (row.expected.kind) {
      case "REQUIRED":
        return "REQUIRED";
      case "UNIQUE":
        return "UNIQUE";
      case "ENUM":
        return `ENUM: ${row.expected.allowed.join(", ")}`;
      case "PATTERN":
        return `PATTERN: ${row.expected.pattern}`;
    }
  };
  const computeCheckResults = (run: MockCheckRun): NonNullable<MockCheckRun["results"]> => {
    const evaluated = evaluateRuleset(
      BASELINE_RULESET,
      { snapshotState: run.snapshotState, fields: run.fields, elements: run.elements },
      { now: () => Date.now() },
    );
    const findings: CheckFinding[] = [];
    const bindingId = snapshotBinding(run.snapshotId) ?? "";
    for (const row of evaluated.rows) {
      if (row.status !== "FAIL" && row.status !== "NOT_EVALUATED") continue;
      const actual = row.reason === "PARAMETER_ABSENT" ? null : typeof row.actual === "string" || typeof row.actual === "number" || typeof row.actual === "boolean" ? row.actual : null;
      const finding: CheckFinding = {
        id: mockUuid(FINDING_ID_BASE + run.seq * FINDING_IDS_PER_RUN, findings.length + 1),
        runId: run.id,
        ruleVersionId: baselineRuleVersionIds.get(row.ruleId) ?? run.rulesetVersionId,
        status: row.status,
        severity: row.severity,
        snapshotId: run.snapshotId,
        elementUniqueId: row.uniqueId,
        actual,
        expected: expectedText(row),
        evidenceRevisionIds: [],
        issueId: null,
        ruleId: row.ruleId,
        ruleVersion: row.ruleVersion,
        ...(row.reason === undefined ? {} : { reason: row.reason }),
        documentKey: row.documentKey,
        // The evaluator caps related ids at MAX_RELATED (20), the contract's maxItems; the generated type is a 20-tuple union.
        ...(row.relatedUniqueIds === undefined || row.relatedUniqueIds.length === 0 ? {} : { relatedUniqueIds: [...row.relatedUniqueIds] as NonNullable<CheckFinding["relatedUniqueIds"]> }),
      };
      findings.push(finding);
      findingMeta.set(finding.id, { runId: run.id, fingerprint: [row.ruleId, row.ruleVersion, bindingId, row.documentKey, row.uniqueId].join("|"), finding });
    }
    const summaries = evaluated.summary.map((s) => ({
      ruleVersionId: baselineRuleVersionIds.get(s.ruleId) ?? run.rulesetVersionId,
      ruleId: s.ruleId,
      title: s.title,
      severity: s.severity,
      pass: s.counts.PASS,
      fail: s.counts.FAIL,
      notApplicable: s.counts.NOT_APPLICABLE,
      notEvaluated: s.counts.NOT_EVALUATED,
    }));
    const coverage = { elements: { ...run.snapshotCoverage }, rules: { ...evaluated.coverage.rules } };
    const partial = run.snapshotState === "PARTIAL" || evaluated.coverage.rules.notEvaluatedRows > 0;
    return { summaries, coverage, findings, partial };
  };
  const advanceCheck = (run: MockCheckRun): void => {
    if (run.state !== "RUNNING" && run.state !== "QUEUED") return;
    if (run.polls < scanPolls) {
      run.polls += 1;
      run.state = "RUNNING";
      run.progress = Math.min(0.9, run.polls / (scanPolls + 1));
      return;
    }
    run.revision += 1;
    run.completedAt = new Date().toISOString();
    if (run.fails) {
      run.state = "FAILED";
      return;
    }
    run.results = computeCheckResults(run);
    run.state = run.results.partial ? "PARTIAL" : "SUCCEEDED";
    run.progress = 1;
  };
  const checkJobBody = (run: MockCheckRun): BridgeResult<"shared.getJob"> => ({
    jobId: run.id,
    state: run.state,
    progress: run.progress,
    correlationId: randomUUID(),
    ...(run.state === "FAILED"
      ? { error: { code: "JOB_RETRY_EXHAUSTED", message: "The check run failed after bounded retries (mock).", correlationId: randomUUID(), retryable: false } }
      : {}),
  });
  const checkRunBody = (run: MockCheckRun): CheckRunBody => ({
    id: run.id,
    snapshotId: run.snapshotId,
    rulesetVersionId: run.rulesetVersionId,
    scopeHash: run.scopeHash,
    state: run.state,
    createdAt: run.createdAt,
    createdBy: MOCK_USER_ID,
    completedAt: run.completedAt,
    coverage: run.results === null ? null : structuredClone(run.results.coverage),
    ruleSummaries: run.results === null ? null : structuredClone(run.results.summaries),
    findingCount: run.results === null ? null : run.results.findings.length,
  });
  const cancelCheck = (method: "shared.cancelJob", run: MockCheckRun, sent: string | undefined): BridgeResponse<"shared.cancelJob"> => {
    if (sent === undefined || sent === "") return fail(method, 428, "PRECONDITION_REQUIRED", "If-Match is required (mock).");
    if (sent !== runEtag(run)) {
      return fail(method, 409, "PRECONDITION_FAILED_STALE", "The job changed; reload it (mock).", false, { currentRevision: run.revision });
    }
    if (run.state === "CANCEL_REQUESTED") return ok(method, checkJobBody(run), { statusCode: 202, etag: runEtag(run) });
    if (run.state !== "RUNNING" && run.state !== "QUEUED") {
      return fail(method, 409, "JOB_ALREADY_TERMINAL", "The job already finished (mock).", false, { job: checkJobBody(run) });
    }
    run.state = "CANCELLED";
    run.revision += 1;
    run.completedAt = new Date().toISOString();
    run.results = null;
    return ok(method, checkJobBody(run), { statusCode: 202, etag: runEtag(run) });
  };

  const startCheck = async (payload: Payload<"startCheck">, options_?: BridgeCallOptions): Promise<BridgeResponse<"shared.startCheck">> => {
    const method = "shared.startCheck";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options_?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const { projectId } = payload.path;
      const { body } = payload;
      const snapshotId = body.snapshotId;
      const stored = snapshotId === undefined ? undefined : publishedSnapshots.get(snapshotId);
      if (snapshotId === undefined || stored?.projectId !== projectId) {
        return fail(method, 422, "VALIDATION_FAILED", "The snapshot is not a published snapshot of this project (mock).", false, undefined, [
          { path: "/body/snapshotId", code: "invalid", message: "Unknown or unpublished snapshot." },
        ]);
      }
      if (body.rulesetVersionId !== rulesetBaseline.id) {
        return fail(method, 422, "VALIDATION_FAILED", "Unknown ruleset version (mock).", false, undefined, [
          { path: "/body/rulesetVersionId", code: "invalid", message: "Unknown ruleset version." },
        ]);
      }
      const agentId = [...publishedIds.entries()].find(([, serverId]) => serverId === snapshotId)?.[0];
      const elements = (agentId === undefined ? undefined : agentSnapshots.get(agentId)?.elements) ?? [];
      const seq = checkRuns.size + 1;
      const partialOption = options.checkPartial?.() === true;
      const run: MockCheckRun = {
        id: mockUuid(CHECK_RUN_ID_BASE, seq),
        seq,
        projectId,
        snapshotId,
        rulesetVersionId: body.rulesetVersionId,
        scopeHash: stored.resource.scopeHash,
        createdAt: new Date().toISOString(),
        completedAt: null,
        state: "QUEUED",
        revision: 1,
        polls: 0,
        progress: 0,
        fails: options.checkFails?.() === true,
        snapshotState: partialOption || stored.resource.state === "PARTIAL" ? "PARTIAL" : "COMPLETE",
        fields: [...stored.resource.fields],
        snapshotCoverage: partialOption ? { expected: elements.length, read: 0, unsupported: 0, failed: elements.length } : { ...stored.resource.coverage },
        elements: partialOption ? [] : structuredClone(elements),
        results: null,
      };
      checkRuns.set(run.id, run);
      return ok(method, checkJobBody(run), { statusCode: 202, etag: runEtag(run) });
    });
  };

  const getCheckRun = async (payload: Payload<"getCheckRun">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getCheckRun">> => {
    const method = "shared.getCheckRun";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const run = checkRuns.get(payload.path.runId);
    if (run?.projectId !== payload.path.projectId) return fail(method, 404, "NOT_FOUND", "Unknown check run (mock).");
    advanceCheck(run);
    return ok(method, checkRunBody(run));
  };

  const listCheckRuns = async (payload: Payload<"listCheckRuns">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listCheckRuns">> => {
    const method = "shared.listCheckRuns";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const query = payload.query ?? {};
    let before = Number.POSITIVE_INFINITY;
    if (query.cursor !== undefined) {
      const match = /^k:(\d+)$/.exec((() => { try { return atob(query.cursor); } catch { return ""; } })());
      if (!match) return invalidCursor(method);
      before = Number(match[1]);
    }
    const limit = Math.max(1, Math.min(MAX_LIMIT, query.limit ?? DEFAULT_LIMIT));
    // Keyset on the creation sequence: newest first, so the cursor is the last seq served.
    const rows = [...checkRuns.values()]
      .filter((r) => r.projectId === payload.path.projectId && (query.snapshotId === undefined || r.snapshotId === query.snapshotId) && r.seq < before)
      .sort((a, b) => b.seq - a.seq);
    const slice = rows.slice(0, limit);
    for (const run of slice) advanceCheck(run);
    const last = slice[slice.length - 1];
    return ok(method, { items: slice.map(checkRunBody), nextCursor: rows.length > limit && last ? btoa(`k:${last.seq}`) : null });
  };

  const FINDING_STATUSES: readonly string[] = ["PASS", "FAIL", "NOT_APPLICABLE", "NOT_EVALUATED"];
  const listFindings = async (payload: Payload<"listFindings">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listFindings">> => {
    const method = "shared.listFindings";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const run = checkRuns.get(payload.path.runId);
    if (run?.projectId !== payload.path.projectId) return fail(method, 404, "NOT_FOUND", "Unknown check run (mock).");
    const query = payload.query ?? {};
    const reject = (path: string, message: string) =>
      fail(method, 422, "VALIDATION_FAILED", message, false, undefined, [{ path, code: "invalid", message }]);
    if (query.discipline !== undefined) return reject("/query/discipline", "Model findings have no discipline filter.");
    let statuses: string[] | undefined;
    if (query.status !== undefined) {
      statuses = query.status.split(",").map((v) => v.trim());
      if (statuses.some((v) => !FINDING_STATUSES.includes(v))) return reject("/query/status", "Unknown finding status.");
    }
    const needle = query.q?.toLowerCase();
    const rows = (run.results?.findings ?? []).filter(
      (f) => (statuses === undefined || statuses.includes(f.status)) && (needle === undefined || `${f.elementUniqueId ?? ""} ${f.ruleId ?? ""}`.toLowerCase().includes(needle)),
    );
    const paged = page(rows, { ...(query.cursor === undefined ? {} : { cursor: query.cursor }), ...(query.limit === undefined ? {} : { limit: query.limit }) });
    if (paged === null) return invalidCursor(method);
    const issues = issuesByProject.get(run.projectId) ?? [];
    const items = paged.items.map((f) => {
      const fingerprint = findingMeta.get(f.id)?.fingerprint;
      // Records are newest first: the first non-CLOSED match is the newest one, else the first CLOSED.
      const linked = fingerprint === undefined ? undefined : (issues.find((r) => r.findingFingerprint === fingerprint && r.issue.status !== "CLOSED") ?? issues.find((r) => r.findingFingerprint === fingerprint));
      return linked === undefined ? f : { ...f, issueId: linked.issue.id, issueStatus: linked.issue.status };
    });
    return ok(method, structuredClone({ ...paged, items }));
  };

  const getIssueFindingStatus = async (payload: Payload<"getIssueFindingStatus">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getIssueFindingStatus">> => {
    const method = "shared.getIssueFindingStatus";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const record = findIssue(payload.path.projectId, payload.path.issueId);
    const findingId = record?.issue.findingId;
    const meta = findingId === undefined || findingId === null ? undefined : findingMeta.get(findingId);
    const origin = meta === undefined ? undefined : checkRuns.get(meta.runId);
    if (record === undefined || findingId === undefined || findingId === null || meta === undefined || origin === undefined) return fail(method, 404, "NOT_FOUND", "Unknown issue or the issue has no finding (mock).");
    const binding = snapshotBinding(origin.snapshotId);
    const later = [...checkRuns.values()]
      .filter((r) => r.projectId === origin.projectId && r.seq > origin.seq && snapshotBinding(r.snapshotId) === binding)
      .sort((a, b) => b.seq - a.seq);
    for (const r of later) advanceCheck(r);
    const latest = later.find((r) => (r.state === "SUCCEEDED" || r.state === "PARTIAL") && r.results !== null && r.completedAt !== null);
    const { finding } = meta;
    const base = { issueId: record.issue.id, findingId, originRunId: origin.id, ruleId: finding.ruleId ?? "", ruleVersion: finding.ruleVersion ?? 1, elementUniqueId: finding.elementUniqueId ?? "" };
    if (latest?.results == null || latest.completedAt === null) return ok(method, { ...base, latest: null });
    const head = { runId: latest.id, state: latest.state, completedAt: latest.completedAt };
    const again = latest.results.findings.find((f) => f.status === "FAIL" && findingMeta.get(f.id)?.fingerprint === meta.fingerprint);
    if (again !== undefined) return ok(method, { ...base, latest: { ...head, result: "STILL_FAILING", findingId: again.id, actual: again.actual, expected: again.expected } });
    const sameRule = latest.results.summaries.some((s) => s.ruleId === finding.ruleId && s.ruleVersionId === finding.ruleVersionId);
    const notFound = latest.state === "SUCCEEDED" && latest.scopeHash === origin.scopeHash && sameRule;
    return ok(method, { ...base, latest: { ...head, result: notFound ? "NOT_FOUND" : "NOT_EVALUATED" } });
  };

  // Seeded dev walkthrough rows: one bound model, one published snapshot, one check run with a FAIL finding, one MODEL issue with its viewpoint.
  {
    const { projectId, context, viewpointId, imageRevisionId, snapshotId, runId } = MOCK_REVIT;
    bindingsByProject.set(projectId, new Set([context.bindingId]));
    evidenceRevisions.set(imageRevisionId, { projectId, sha256: MOCK_PNG_SHA256, sizeBytes: MOCK_PNG.byteLength });
    const target: ViewpointTarget = { context: { ...context }, viewUniqueId: MOCK_REVIT.viewUniqueId, elementUniqueIds: [MOCK_REVIT.elementUniqueId] };
    viewpoints.set(viewpointId, {
      projectId,
      viewpoint: { id: viewpointId, imageRevisionId, imageSha256: MOCK_PNG_SHA256, capturedAt: "2026-01-01T08:00:00.000Z", sourceKind: "REVIT_CAPTURE", target },
    });
    // The seeded image is ready at once; only freshly made viewpoints report SOURCE_NOT_READY first.
    imageNotReadyServed.add(viewpointId);
    const fields: [string, ...string[]] = ["builtin:ALL_MODEL_MARK"];
    const scope = { kind: "ALL_MODEL" as const, elementRefs: [], includeLinks: false, scopeHash: "0".repeat(64) };
    const element: SnapshotElement = {
      uniqueId: MOCK_REVIT.elementUniqueId,
      documentKey: context.documentKey,
      linkInstancePath: [],
      // Not ABC-123: the one FAIL finding.
      parameters: [{ parameterIdentity: "builtin:ALL_MODEL_MARK", value: "dam-b-01" }],
    };
    const coverage = { expected: 1, read: 1, unsupported: 0, failed: 0 };
    const createdAt = "2026-01-01T08:00:00.000Z";
    publishedSnapshots.set(snapshotId, {
      projectId,
      resource: {
        id: snapshotId,
        bindingId: context.bindingId,
        sessionId: context.sessionId,
        documentKey: context.documentKey,
        revitBuild: context.revitBuild,
        epochStart: context.epoch,
        epochEnd: context.epoch,
        scopeHash: scope.scopeHash,
        scope,
        fields,
        state: "COMPLETE",
        coverage,
        elementCount: 1,
        pageCount: 1,
        receivedPages: 1,
        contentSha256: "1".repeat(64),
        createdAt,
        completedAt: createdAt,
        createdBy: MOCK_USER_ID,
      },
    });
    const run: MockCheckRun = {
      id: runId,
      seq: 1,
      projectId,
      snapshotId,
      rulesetVersionId: rulesetBaseline.id,
      scopeHash: scope.scopeHash,
      createdAt,
      completedAt: createdAt,
      state: "SUCCEEDED",
      revision: 2,
      polls: scanPolls,
      progress: 1,
      fails: false,
      snapshotState: "COMPLETE",
      fields,
      snapshotCoverage: coverage,
      elements: [element],
      results: null,
    };
    run.results = computeCheckResults(run);
    checkRuns.set(run.id, run);
  }

  // Settings per scope id, in memory. Provider keys are never stored: only a credentialRefs indicator.
  interface MockSettingsRecord { scope: "USER" | "TENANT"; revision: number; values: Map<string, string | number | boolean | null>; credentialRefs: string[] }
  const settingsByScope = new Map<string, MockSettingsRecord>([
    [MOCK_SETTINGS_SCOPE_IDS.user, {
      scope: "USER", revision: 1, credentialRefs: [],
      values: new Map<string, string | number | boolean | null>([["ui.density", "COMFORTABLE"], ["ui.theme", "light"], ["ui.language", "vi"], ["ui.panelRatio", 0.5]]),
    }],
    [MOCK_SETTINGS_SCOPE_IDS.tenant, {
      scope: "TENANT", revision: 1, credentialRefs: ["00000000-0000-4000-8000-00000000f001"],
      values: new Map<string, string | number | boolean | null>([["provider.kind", "OPENAI_COMPATIBLE"], ["provider.baseUrl", "https://llm.example.test/v1"], ["provider.model.default", "mock-model"], ["provider.egress.projectDocuments", false]]),
    }],
  ]);
  const settingsEtag = (scopeId: string, revision: number): string => `W/"s-${scopeId}-${revision}"`;
  const settingsBody = (scopeId: string, rec: MockSettingsRecord): BridgeResult<"shared.getSettings"> => {
    const values = [...rec.values].map(([key, value]) => ({ key, value, origin: rec.scope }));
    return { scopeId, revision: rec.revision, effectiveHash: mockEffectiveHash(values.map((v) => ({ ...v, origin: "TENANT_DEFAULT" as const }))), values, credentialRefs: [...rec.credentialRefs] };
  };

  const getSettings = async (payload: Payload<"getSettings">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getSettings">> => {
    const method = "shared.getSettings";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const { scopeId } = payload.path;
    const rec = settingsByScope.get(scopeId);
    if (rec === undefined) return fail(method, 404, "NOT_FOUND", "Unknown settings scope (mock).");
    return ok(method, settingsBody(scopeId, rec), { etag: settingsEtag(scopeId, rec.revision) });
  };

  const saveSettings = async (payload: Payload<"saveSettings">, options?: BridgeCallOptions): Promise<BridgeResponse<"shared.saveSettings">> => {
    const method = "shared.saveSettings";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    return withIntent(method, options?.intentId, { path: payload.path, header: payload.header, body: payload.body }, () => {
      const { scopeId } = payload.path;
      const rec = settingsByScope.get(scopeId);
      if (rec === undefined) return fail(method, 404, "NOT_FOUND", "Unknown settings scope (mock).");
      const rejected = checkEtag(method, payload.header, settingsEtag(scopeId, rec.revision), rec.revision);
      if (rejected) return rejected;
      const checked = validate("settings-update", payload.body);
      if (!checked.ok) {
        return fail(method, 422, "VALIDATION_FAILED", "The settings body is invalid (mock).", false, undefined, bodyErrors(checked.errors));
      }
      if (payload.body.scope !== rec.scope) {
        return fail(method, 422, "VALIDATION_FAILED", "The scope does not match the settings scope id (mock).", false, undefined, [
          { path: "/body/scope", code: "scope", message: `scope must be ${rec.scope}` },
        ]);
      }
      // PATCH: a null value removes the key; omitted keys keep their stored value.
      for (const { key, value } of payload.body.values) {
        if (value === null) rec.values.delete(key);
        else rec.values.set(key, value);
      }
      rec.credentialRefs = [...payload.body.credentialRefs];
      rec.revision += 1;
      return ok(method, settingsBody(scopeId, rec), { etag: settingsEtag(scopeId, rec.revision) });
    });
  };

  const events: EventApi = {
    // Mock mode never emits events; the unsubscribe function is a no-op.
    subscribe: () => Promise.resolve(() => undefined),
    resync: () => undefined,
    disposeAll: () => {
      for (const url of blobUrls.values()) URL.revokeObjectURL(url);
      blobUrls.clear();
    },
  };

  const fallback = createFallbackApi(sessionId, randomUUID);
  return {
    ...fallback,
    desktop: { ...fallback.desktop, bootstrap, focusServerViewpoint, publishSnapshot },
    auth: { ...fallback.auth, signIn, signOut },
    shared: {
      ...fallback.shared,
      listProjects,
      listIssues,
      listIssueActivity,
      getNotifications,
      ackNotification,
      getIssue,
      transitionIssue,
      updateIssue,
      getIssueCounts,
      getCurrentUser,
      addIssueComment,
      createIssue,
      readAudit,
      listFamilies,
      listDocuments,
      listDevices,
      revokeDevice,
      getDocument,
      listModels,
      listReferences,
      createReference,
      approveReference,
      archiveReference,
      createProject,
      getProject,
      updateProject,
      archiveProject,
      cloneProject,
      listMembers,
      manageMembers,
      finalizeUpload,
      getJob,
      cancelJob,
      getDocumentPages,
      createDocument,
      createDocumentRevision,
      getConfigVersion,
      publishProjectConfig,
      listBasisVersions,
      createBasisVersion,
      approveBasis,
      createViewpoint,
      getViewpoint,
      getModelSnapshot,
      listRulesetVersions,
      startCheck,
      getCheckRun,
      listCheckRuns,
      listFindings,
      getIssueFindingStatus,
      getSettings,
      saveSettings,
    },
    local: { ...fallback.local, localHandshake, localContext, listOpenDocuments, startSnapshot, getSnapshotPage, captureViewpoint, getViewpointImage: localGetViewpointImage },
    assets: { ...fallback.assets, export: exportAsset, exportIssues, pick: pickAsset, upload: uploadAsset, uploadViewpointImage, getViewpointImage, getIssueEvidenceImage },
    events,
  } satisfies Window["machBim"];
}

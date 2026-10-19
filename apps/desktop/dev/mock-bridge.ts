import type { BridgeMethod, BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { createBridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeApi, BridgeCallOptions, BridgeResponse, BridgeTransport, EventApi } from "@mach-bim/desktop-preload";
import { createFixtures, MOCK_SESSION_ID, MOCK_USER_ID } from "./fixtures.js";
import type { Fixtures } from "./fixtures.js";

export type MockBridge = Window["machBim"];

export type MockErrorStatus = 403 | 422 | 500;
export type MockErrorMethod = "listProjects" | "listIssues" | "getNotifications";

export interface MockBridgeOptions {
  /** Simulated latency per call in milliseconds. */
  latencyMs?: number;
  /** Every list call (projects, issues, notifications) fails with this status until the flag is removed. */
  errorStatus?: MockErrorStatus;
  /** Limits `errorStatus` to one list method. */
  errorMethod?: MockErrorMethod;
  /** Overrides static error options on each list call (used by the mock page's URL flags). */
  readErrorOptions?: () => Pick<MockBridgeOptions, "errorStatus" | "errorMethod">;
  /** Start in SIGNED_OUT instead of SIGNED_IN. */
  signedOut?: boolean;
  rendererSessionId?: string;
  randomUUID?: () => string;
  fixtures?: Fixtures;
}

export const DEFAULT_LATENCY_MS = 250;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const ERROR_BODIES: Readonly<Record<MockErrorStatus, { code: string; message: string; retryable: boolean }>> = {
  403: { code: "FORBIDDEN", message: "Access denied (mock).", retryable: false },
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

export function createMockBridge(options: MockBridgeOptions = {}) {
  const latencyMs = options.latencyMs ?? DEFAULT_LATENCY_MS;
  const sessionId = options.rendererSessionId ?? MOCK_SESSION_ID;
  const randomUUID = options.randomUUID ?? (() => globalThis.crypto.randomUUID());
  const data = options.fixtures ?? createFixtures();
  let authState: AuthState = options.signedOut ? "SIGNED_OUT" : "SIGNED_IN";
  /** Set by signIn: the next bootstrap reports SIGNED_IN, mimicking the main process. */
  let signInPending = false;
  const notifications = data.notifications.map((n) => ({ ...n }));

  const delay = (): Promise<void> => (latencyMs > 0 ? new Promise((r) => setTimeout(r, latencyMs)) : Promise.resolve());

  const base = <M extends BridgeMethod>(method: M) => ({
    bridgeVersion: 1 as const,
    requestId: randomUUID(),
    rendererSessionId: sessionId,
    method,
  });
  const ok = <M extends BridgeMethod>(method: M, result: BridgeResult<M>): BridgeResponse<M> => ({
    ...base(method),
    ok: true,
    statusCode: 200,
    result,
  });
  const fail = <M extends BridgeMethod>(
    method: M,
    statusCode: number,
    code: string,
    message: string,
    retryable = false,
  ): BridgeResponse<M> => ({
    ...base(method),
    ok: false,
    statusCode,
    error: { code, message, correlationId: randomUUID(), retryable },
  });

  const bootstrapResult = (): BridgeResult<"desktop.bootstrap"> => ({
    bridgeVersion: 1,
    specVersion: "2.2",
    rendererSessionId: sessionId,
    authState,
    userId: authState === "SIGNED_IN" ? MOCK_USER_ID : null,
    agentState: "OFFLINE",
    enabledMethods: [
      "desktop.bootstrap",
      "auth.signIn",
      "auth.signOut",
      ...(authState === "SIGNED_IN"
        ? (["shared.listProjects", "shared.listIssues", "shared.getNotifications", "shared.ackNotification"] as const)
        : []),
    ],
  });

  /** Sticky injected error: every matching list call fails while the flag is set. */
  const injected = <M extends BridgeMethod>(method: M, name: MockErrorMethod): BridgeResponse<M> | null => {
    const { errorStatus, errorMethod } = options.readErrorOptions?.() ?? options;
    if (errorStatus === undefined || (errorMethod !== undefined && errorMethod !== name)) return null;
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
    const rows = data.projects
      .filter((r) => matchesText(query["q"], r.project.code, r.project.name))
      .filter((r) => query["status"] === undefined || query["status"] === "" || (query["status"] === "ARCHIVED") === r.project.archived)
      .filter((r) => !query["discipline"] || r.discipline === query["discipline"])
      .filter((r) => !query["phase"] || r.project.phase === query["phase"])
      .filter((r) => query["memberOnly"] !== true || r.member)
      .map((r) => r.project);
    const result = page(rows, query);
    return result ? ok(method, result) : invalidCursor(method);
  };

  const listIssues = async (payload: Payload<"listIssues">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.listIssues">> => {
    const method = "shared.listIssues";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "listIssues");
    if (denied) return denied;
    const query: Query = payload.query ?? {};
    const records = data.issuesByProject.get(payload.path.projectId);
    if (!records) return fail(method, 404, "NOT_FOUND", "Unknown project (mock).");
    const rows = records
      .filter((r) => matchesText(query["q"], r.issue.title))
      .filter((r) => !query["status"] || String(query["status"]).split(",").includes(r.issue.status))
      .filter((r) => !query["discipline"] || r.discipline === query["discipline"])
      .filter((r) => !query["assigneeId"] || r.issue.assigneeId === query["assigneeId"])
      .filter((r) => !query["severity"] || r.severity === query["severity"])
      .filter((r) => query["overdue"] === undefined || r.overdue === query["overdue"])
      .map((r) => r.issue);
    const result = page(rows, query);
    return result ? ok(method, result) : invalidCursor(method);
  };

  const getNotifications = async (payload: Payload<"getNotifications">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.getNotifications">> => {
    const method = "shared.getNotifications";
    await delay();
    const denied = unauthenticated(method) ?? injected(method, "getNotifications");
    if (denied) return denied;
    const query: Query = payload.query ?? {};
    const rows = notifications.filter((n) => matchesText(query["q"], n.type));
    const result = page(rows, query);
    return result ? ok(method, result) : invalidCursor(method);
  };

  const ackNotification = async (payload: Payload<"ackNotification">, _options?: BridgeCallOptions): Promise<BridgeResponse<"shared.ackNotification">> => {
    const method = "shared.ackNotification";
    await delay();
    const denied = unauthenticated(method);
    if (denied) return denied;
    const found = notifications.find((n) => n.id === payload.path.notificationId);
    if (!found) return fail(method, 404, "NOT_FOUND", "Unknown notification (mock).");
    // Idempotent: acknowledging a read notification keeps its original readAt.
    found.readAt ??= new Date().toISOString();
    return ok(method, { ...found });
  };

  const events: EventApi = {
    // Mock mode never emits events; the unsubscribe function is a no-op.
    subscribe: () => Promise.resolve(() => undefined),
    resync: () => undefined,
    disposeAll: () => undefined,
  };

  const fallback = createFallbackApi(sessionId, randomUUID);
  return {
    ...fallback,
    desktop: { ...fallback.desktop, bootstrap },
    auth: { ...fallback.auth, signIn, signOut },
    shared: { ...fallback.shared, listProjects, listIssues, getNotifications, ackNotification },
    events,
  } satisfies Window["machBim"];
}

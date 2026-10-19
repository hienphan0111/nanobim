import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeMethod, BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeCallOptions, EventApi } from "@mach-bim/desktop-preload";
import { createFixtures, MOCK_SESSION_ID, MOCK_USER_ID } from "./fixtures.js";
import type { Fixtures } from "./fixtures.js";

export type MockBridge = Window["machBim"];

export type MockErrorStatus = 403 | 422 | 500;

export interface MockBridgeOptions {
  /** Simulated latency per call in milliseconds. */
  latencyMs?: number;
  /** The next list call (projects, issues, notifications) fails with this status. */
  errorStatus?: MockErrorStatus;
  /** Start in SIGNED_OUT instead of SIGNED_IN. */
  signedOut?: boolean;
  rendererSessionId?: string;
  randomUUID?: () => string;
  fixtures?: Fixtures;
}

export const DEFAULT_LATENCY_MS = 250;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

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

export function createMockBridge(options: MockBridgeOptions = {}): MockBridge {
  const latencyMs = options.latencyMs ?? DEFAULT_LATENCY_MS;
  const sessionId = options.rendererSessionId ?? MOCK_SESSION_ID;
  const randomUUID = options.randomUUID ?? (() => globalThis.crypto.randomUUID());
  const data = options.fixtures ?? createFixtures();
  let pendingError: MockErrorStatus | undefined = options.errorStatus;
  let authState: AuthState = options.signedOut ? "SIGNED_OUT" : "SIGNED_IN";
  /** Set by signIn: the next bootstrap reports SIGNED_IN, mimicking the main process. */
  let signInPending = false;
  const notifications = data.notifications.map((n) => ({ ...n }));

  const delay = (): Promise<void> => (latencyMs > 0 ? new Promise((r) => setTimeout(r, latencyMs)) : Promise.resolve());

  const base = (method: string) => ({ bridgeVersion: 1 as const, requestId: randomUUID(), rendererSessionId: sessionId, method });
  const ok = (method: string, result: unknown, etag?: string) => ({
    ...base(method),
    ok: true as const,
    statusCode: 200,
    result,
    ...(etag ? { etag } : {}),
  });
  const fail = (method: string, statusCode: number, code: string, message: string, retryable = false) => ({
    ...base(method),
    ok: false as const,
    statusCode,
    error: { code, message, correlationId: randomUUID(), retryable },
  });

  const bootstrapResult = () => ({
    bridgeVersion: 1 as const,
    specVersion: "2.2" as const,
    rendererSessionId: sessionId,
    authState,
    userId: authState === "SIGNED_IN" ? MOCK_USER_ID : null,
    agentState: "OFFLINE" as const,
    enabledMethods: [
      "desktop.bootstrap",
      "auth.signIn",
      "auth.signOut",
      ...(authState === "SIGNED_IN"
        ? ["shared.listProjects", "shared.listIssues", "shared.getNotifications", "shared.ackNotification"]
        : []),
    ],
  });

  /** One-shot injected error for list calls. */
  const injected = (method: string): ReturnType<typeof fail> | null => {
    if (pendingError === undefined) return null;
    const status = pendingError;
    pendingError = undefined;
    const body = ERROR_BODIES[status];
    return fail(method, status, body.code, body.message, body.retryable);
  };

  const unauthenticated = (method: string) =>
    authState === "SIGNED_IN" ? null : fail(method, 401, "UNAUTHENTICATED", "Not signed in (mock).");

  const invalidCursor = (method: string) => fail(method, 422, "UNPROCESSABLE_ENTITY", "Invalid cursor (mock).");

  const handlers: Record<string, (payload: unknown, call: BridgeCallOptions) => unknown> = {
    "desktop.bootstrap": () => {
      if (signInPending && authState === "AUTHENTICATING") {
        authState = "SIGNED_IN";
        signInPending = false;
      }
      return ok("desktop.bootstrap", bootstrapResult());
    },
    "auth.signIn": () => {
      if (authState !== "SIGNED_IN") {
        authState = "AUTHENTICATING";
        signInPending = true;
      }
      return ok("auth.signIn", bootstrapResult());
    },
    "auth.signOut": () => {
      authState = "SIGNED_OUT";
      signInPending = false;
      return ok("auth.signOut", bootstrapResult());
    },
    "shared.listProjects": (payload) => {
      const method = "shared.listProjects";
      const denied = unauthenticated(method) ?? injected(method);
      if (denied) return denied;
      const query = ((payload as { query?: Query }).query ?? {}) as Query;
      const rows = data.projects
        .filter((r) => matchesText(query["q"], r.project.code, r.project.name))
        .filter((r) => query["status"] === undefined || query["status"] === "" || (query["status"] === "ARCHIVED") === r.project.archived)
        .filter((r) => !query["discipline"] || r.discipline === query["discipline"])
        .filter((r) => !query["phase"] || r.project.phase === query["phase"])
        .filter((r) => query["memberOnly"] !== true || r.member)
        .map((r) => r.project);
      const result = page(rows, query);
      return result ? ok(method, result) : invalidCursor(method);
    },
    "shared.listIssues": (payload) => {
      const method = "shared.listIssues";
      const denied = unauthenticated(method) ?? injected(method);
      if (denied) return denied;
      const { path, query: rawQuery } = payload as { path: { projectId: string }; query?: Query };
      const query = rawQuery ?? {};
      const records = data.issuesByProject.get(path.projectId);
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
    },
    "shared.getNotifications": (payload) => {
      const method = "shared.getNotifications";
      const denied = unauthenticated(method) ?? injected(method);
      if (denied) return denied;
      const query = ((payload as { query?: Query }).query ?? {}) as Query;
      const rows = notifications.filter((n) => matchesText(query["q"], n.type));
      const result = page(rows, query);
      return result ? ok(method, result) : invalidCursor(method);
    },
    "shared.ackNotification": (payload) => {
      const method = "shared.ackNotification";
      const denied = unauthenticated(method);
      if (denied) return denied;
      const { notificationId } = (payload as { path: { notificationId: string } }).path;
      const found = notifications.find((n) => n.id === notificationId);
      if (!found) return fail(method, 404, "NOT_FOUND", "Unknown notification (mock).");
      // Idempotent: acknowledging a read notification keeps its original readAt.
      found.readAt ??= new Date().toISOString();
      return ok(method, { ...found });
    },
  };

  const groups: Record<string, Record<string, unknown>> = {};
  for (const method of Object.keys(BRIDGE_REGISTRY) as BridgeMethod[]) {
    const dot = method.indexOf(".");
    const handler =
      handlers[method] ??
      (() => fail(method, 501, "CAPABILITY_NOT_ENABLED", "This method is not available in mock mode."));
    (groups[method.slice(0, dot)] ??= {})[method.slice(dot + 1)] = async (payload: unknown, call: BridgeCallOptions = {}) => {
      await delay();
      return handler(payload, call);
    };
  }

  const events: EventApi = {
    // Mock mode never emits events; the unsubscribe function is a no-op.
    subscribe: () => Promise.resolve(() => undefined),
    resync: () => undefined,
    disposeAll: () => undefined,
  };

  // The group/name layout comes from the same registry keys that define BridgeApi.
  return { ...groups, events } as unknown as MockBridge;
}

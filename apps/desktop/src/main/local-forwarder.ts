import type { AgentState, BridgeHandler, HandlerOutcome } from "@mach-bim/bridge-core";
import type { LocalAgentChannel, LocalMethod, ProjectBindingsChannel } from "./agent-link.js";
import type { ProjectBindingsSource } from "./project-bindings-source.js";

export interface LocalForwarderOptions {
  agentState: () => AgentState;
  channel: () => LocalAgentChannel | undefined;
  /** Receives only `local.forward <method> <code|OK>`. */
  log: (line: string) => void;
  /** When set, the project's bindings are pushed to the agent before each handshake/context forward. */
  bindings?: { source: ProjectBindingsSource; channel: () => ProjectBindingsChannel | undefined };
}

const fail = (statusCode: number, code: string, message: string, retryable: boolean, fieldErrors?: { path: string; code: string; message: string }[]): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable, ...(fieldErrors ? { fieldErrors } : {}) },
});

const unavailable = (retryable: boolean) => fail(503, "AGENT_UNAVAILABLE", "Local agent is unavailable", retryable);

/** Agent error codes surfaced to the renderer as 409 with the same code. */
const CONFLICT_MESSAGES = new Map([
  ["AGENT_BUILD_HASH_MISMATCH", "Local agent build does not match"],
  ["LOCAL_HANDSHAKE_REQUIRED", "Local handshake is required"],
  ["DEVICE_NOT_ENROLLED", "Device is not enrolled"],
  ["SNAPSHOT_STALE", "Snapshot is stale"],
  ["CONTEXT_MISMATCH", "Revit context does not match"],
  ["REVIT_BUSY", "Revit is busy"],
  ["IDEMPOTENCY_CONFLICT", "Idempotency key was reused with a different request"],
]);
const RETRYABLE_CONFLICTS = new Set(["REVIT_BUSY"]);
const BAD_REQUEST_MESSAGES = new Map([
  ["SCOPE_UNSUPPORTED", "Snapshot scope is not supported"],
  ["CURSOR_INVALID", "Cursor is invalid"],
]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Builds the agent request for a snapshot method, or undefined when the command payload is malformed. */
function snapshotRequest(method: "local.startSnapshot" | "local.getSnapshotPage", payload: Record<string, unknown>): object | undefined {
  const { path, header, body, query } = payload;
  if (!isRecord(path)) return undefined;
  if (method === "local.startSnapshot") {
    if (!isRecord(header) || !isRecord(body)) return undefined;
    return { path, header, body };
  }
  const cursor = isRecord(query) ? query["cursor"] : undefined;
  return {
    path: { projectId: path["projectId"], snapshotId: path["snapshotId"] },
    query: cursor === undefined ? {} : { cursor },
  };
}

function isLocalMethod(method: string): method is LocalMethod {
  return (
    method === "local.localHandshake" ||
    method === "local.localContext" ||
    method === "local.listOpenDocuments" ||
    method === "local.startSnapshot" ||
    method === "local.getSnapshotPage"
  );
}

/** Serves the `local.*` methods (handshake, context, open documents, snapshots) over the agent link; never logs payload values. */
export function createLocalForwarder(options: LocalForwarderOptions): BridgeHandler {
  const { bindings } = options;
  // Per-project tail so an older push can never land after a newer one.
  const pushTails = new Map<string, Promise<void>>();
  const pushBindings = (projectId: string): Promise<void> => {
    const run = async (): Promise<void> => {
      const channel = bindings?.channel();
      if (!bindings || !channel) return;
      try {
        const listed = await bindings.source.get(projectId);
        const result = await channel.setProjectBindings({
          projectId,
          bindings: listed.kind === "OK" ? listed.bindings : [],
        });
        if (result === "UNSUPPORTED") options.log("local.bindings UNSUPPORTED");
        else if (result !== "OK") options.log(`local.bindings ${result.code}`);
      } catch {
        options.log("local.bindings INTERNAL");
      }
    };
    const tail = (pushTails.get(projectId) ?? Promise.resolve()).then(run);
    pushTails.set(projectId, tail);
    void tail.then(() => {
      if (pushTails.get(projectId) === tail) pushTails.delete(projectId);
    });
    return tail;
  };
  return async (command) => {
    const method: string = command.method;
    if (!isLocalMethod(method)) return fail(500, "INTERNAL", "Internal error", false);
    const logged = (code: string, outcome: HandlerOutcome): HandlerOutcome => {
      options.log(`local.forward ${method} ${code}`);
      return outcome;
    };
    // Snapshot methods send the whole {path, header?, body? | query?} envelope; the list read sends the empty object.
    const isSnapshot = method === "local.startSnapshot" || method === "local.getSnapshotPage";
    const request = isSnapshot ? snapshotRequest(method, command.payload) : undefined;
    if (isSnapshot && !request) return logged("INTERNAL", fail(500, "INTERNAL", "Internal error", false));
    const body = request ?? (method === "local.listOpenDocuments" ? {} : command.payload["body"]);
    if (typeof body !== "object" || body === null) return logged("INTERNAL", fail(500, "INTERNAL", "Internal error", false));
    if (method === "local.localContext") {
      const pathProject = (command.payload["path"] as { projectId?: unknown } | undefined)?.projectId;
      if (pathProject !== (body as { projectId?: unknown }).projectId) {
        return logged(
          "VALIDATION_FAILED",
          fail(400, "VALIDATION_FAILED", "Request is invalid", false, [
            { path: "/body/projectId", code: "mismatch", message: "body.projectId must equal path.projectId" },
          ]),
        );
      }
    }
    const channel = options.channel();
    if (options.agentState() !== "READY" || !channel) return logged("AGENT_UNAVAILABLE", unavailable(true));
    if (bindings && method !== "local.listOpenDocuments" && method !== "local.getSnapshotPage") {
      const projectId = isSnapshot
        ? (command.payload["path"] as { projectId?: unknown } | undefined)?.projectId
        : (body as { projectId?: unknown }).projectId;
      if (typeof projectId === "string") await pushBindings(projectId);
    }
    const outcome = await channel.request(method, body);
    switch (outcome.kind) {
      case "OK":
        options.log(`local.forward ${method} OK`);
        return { ok: true, statusCode: 200, result: outcome.result };
      case "UNSUPPORTED":
      case "UNAVAILABLE":
        return logged(outcome.kind, unavailable(true));
      case "PROTOCOL_VIOLATION":
        return logged(outcome.kind, unavailable(false));
      case "AGENT_ERROR": {
        const code = outcome.code;
        const conflict = CONFLICT_MESSAGES.get(code);
        if (conflict !== undefined) return logged(code, fail(409, code, conflict, RETRYABLE_CONFLICTS.has(code)));
        const badRequest = BAD_REQUEST_MESSAGES.get(code);
        if (badRequest !== undefined) return logged(code, fail(400, code, badRequest, false));
        if (code === "NOT_FOUND" && isSnapshot) return logged(code, fail(404, code, "Snapshot not found", false));
        if (code === "INVALID_REQUEST") return logged(code, fail(400, "VALIDATION_FAILED", "Request is invalid", false));
        return logged(code, unavailable(code === "DEADLINE_EXCEEDED" || code === "BACKPRESSURE"));
      }
    }
  };
}

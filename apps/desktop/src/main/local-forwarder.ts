import type { AgentState, BridgeHandler, HandlerOutcome } from "@mach-bim/bridge-core";
import { IMAGE_DEADLINE_MS } from "./agent-link.js";
import type { LocalAgentChannel, LocalMethod, ProjectBindingsChannel } from "./agent-link.js";
import { readImage } from "./viewpoint-image-read.js";
import type { ViewpointImageAssets } from "./viewpoint-image-assets.js";
import type { ProjectBindingsSource } from "./project-bindings-source.js";

export interface LocalForwarderOptions {
  agentState: () => AgentState;
  channel: () => LocalAgentChannel | undefined;
  /** Receives only `local.forward <method> <code|OK>`. */
  log: (line: string) => void;
  /** Registry for `local.getViewpointImage` handles; without it the method answers AGENT_UNAVAILABLE. */
  images?: Pick<ViewpointImageAssets, "register">;
  /** When set, the project's bindings are pushed to the agent before each handshake/context/snapshot/capture forward. */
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
  ["CAPTURE_FAILED", "The view could not be captured"],
  ["FOCUS_FAILED", "The viewpoint could not be focused"],
]);
const RETRYABLE_CONFLICTS = new Set(["REVIT_BUSY"]);
const BAD_REQUEST_MESSAGES = new Map([
  ["SCOPE_UNSUPPORTED", "Snapshot scope is not supported"],
  ["CURSOR_INVALID", "Cursor is invalid"],
]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Builds the agent request for a snapshot/capture method, or undefined when the command payload is malformed. */
function snapshotRequest(
  method: "local.startSnapshot" | "local.getSnapshotPage" | "local.captureViewpoint" | "local.focusViewpoint",
  payload: Record<string, unknown>,
): object | undefined {
  const { path, header, body, query } = payload;
  if (!isRecord(path)) return undefined;
  if (method === "local.startSnapshot" || method === "local.captureViewpoint" || method === "local.focusViewpoint") {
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
    method === "local.getSnapshotPage" ||
    method === "local.captureViewpoint" ||
    method === "local.focusViewpoint"
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GET_IMAGE = "local.getViewpointImage";

/** Serves the `local.*` methods (handshake, context, open documents, snapshots, viewpoint capture and image) over the agent link; never logs payload values. */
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
  const getViewpointImage = async (payload: Record<string, unknown>): Promise<HandlerOutcome> => {
    const logged = (code: string, outcome: HandlerOutcome): HandlerOutcome => {
      options.log(`local.forward ${GET_IMAGE} ${code}`);
      return outcome;
    };
    const path = payload["path"];
    const valid =
      Object.keys(payload).every((k) => k === "path") &&
      isRecord(path) &&
      Object.keys(path).every((k) => k === "projectId" || k === "viewpointId") &&
      typeof path["projectId"] === "string" &&
      UUID.test(path["projectId"]) &&
      typeof path["viewpointId"] === "string" &&
      UUID.test(path["viewpointId"]);
    if (!valid) return logged("VALIDATION_FAILED", fail(400, "VALIDATION_FAILED", "Request is invalid", false));
    const channel = options.channel();
    if (options.agentState() !== "READY" || !channel || !options.images) return logged("AGENT_UNAVAILABLE", unavailable(true));
    const { projectId, viewpointId } = path as { projectId: string; viewpointId: string };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const deadline = new Promise<"DEADLINE">((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve("DEADLINE");
      }, IMAGE_DEADLINE_MS);
    });
    let read;
    try {
      read = await Promise.race([readImage(channel, projectId, viewpointId, () => expired), deadline]);
    } finally {
      clearTimeout(timer);
    }
    if (read === "DEADLINE") return logged("DEADLINE_EXCEEDED", unavailable(true));
    if (!read.ok) {
      switch (read.outcome) {
        case "ERROR": {
          if (read.code === "NOT_FOUND") return logged(read.code, fail(404, read.code, "Viewpoint not found", false));
          const conflict = CONFLICT_MESSAGES.get(read.code);
          if (conflict !== undefined) return logged(read.code, fail(409, read.code, conflict, RETRYABLE_CONFLICTS.has(read.code)));
          if (read.code === "INVALID_REQUEST") return logged(read.code, fail(400, "VALIDATION_FAILED", "Request is invalid", false));
          return logged(read.code, unavailable(read.code === "DEADLINE_EXCEEDED" || read.code === "BACKPRESSURE"));
        }
        case "VIOLATION":
          return logged("PROTOCOL_VIOLATION", unavailable(false));
        default:
          return logged(read.outcome, unavailable(read.outcome !== "INVALID"));
      }
    }
    const { id, expiresAt } = options.images.register(new Uint8Array(read.bytes));
    options.log(`local.forward ${GET_IMAGE} OK`);
    return {
      ok: true,
      statusCode: 200,
      result: {
        viewpointId,
        mediaType: "image/png",
        sha256: read.sha256,
        byteLength: read.bytes.length,
        imageUrl: `app://mach-bim/__viewpoint-image/${id}`,
        expiresAt,
      },
    };
  };
  return async (command) => {
    const method: string = command.method;
    if (method === GET_IMAGE) return getViewpointImage(command.payload);
    if (!isLocalMethod(method)) return fail(500, "INTERNAL", "Internal error", false);
    const logged = (code: string, outcome: HandlerOutcome): HandlerOutcome => {
      options.log(`local.forward ${method} ${code}`);
      return outcome;
    };
    // Snapshot methods send the whole {path, header?, body? | query?} envelope; the list read sends the empty object.
    const isSnapshot = method === "local.startSnapshot" || method === "local.getSnapshotPage" || method === "local.captureViewpoint" || method === "local.focusViewpoint";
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
        if (method === "local.focusViewpoint" && code === "DEADLINE_EXCEEDED") {
          return logged(code, fail(504, code, "Request deadline exceeded", true));
        }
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

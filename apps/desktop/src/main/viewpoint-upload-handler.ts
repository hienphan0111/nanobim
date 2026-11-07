import { randomUUID } from "node:crypto";
import { BackendRequestError, buildBackendRequest, effectiveDeadline, systemClock } from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler, DeadlineClock, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import type { AgentState } from "@mach-bim/bridge-core";
import type { LocalAgentChannel } from "./agent-link.js";
import type { BackendFetch } from "./backend-forwarder.js";
import { UPLOAD_DEADLINE_MARGIN_MS, backendErrorCode, isAllowedUploadUrl, readSmallJson } from "./upload-handler.js";
import { readImage } from "./viewpoint-image-read.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ViewpointPutInit {
  method: "PUT";
  headers: Record<string, string>;
  body: Blob;
  redirect: "error";
  credentials: "omit";
  signal: AbortSignal;
}

export interface ViewpointUploadOptions {
  agentState: () => AgentState;
  channel: () => LocalAgentChannel | undefined;
  backend: {
    baseUrl: string;
    getAccessToken: () => string | undefined;
    /** Call for `createUploadIntent`; carries the user bearer. */
    fetch: BackendFetch;
    allowInsecureLoopback?: boolean;
  };
  /** Fetch for the presigned URL (`net.fetch`). It never receives an Authorization header. */
  fetch: (url: string, init: ViewpointPutInit) => Promise<Response>;
  clock?: DeadlineClock;
  newKey?: () => string;
  /** Registers an abort callback; called with a session id on session end, without one on sign-out. */
  subscribeAbort?: (abort: (rendererSessionId?: string) => void) => () => void;
  log?: (line: string) => void;
}

const fail = (statusCode: number, code: string, message: string, retryable = false, backendCode?: string): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable, ...(backendCode !== undefined ? { details: { backendCode } } : {}) },
});

const transport = () => fail(502, "UPLOAD_TRANSPORT_FAILED", "Upload failed", true);
const rejected = (status: number, backendCode: string) => fail(status, "UPLOAD_REJECTED", "Upload was rejected", false, backendCode);
const deadline = () => fail(504, "DEADLINE_EXCEEDED", "Request deadline exceeded", true);
const unavailable = (retryable: boolean) => fail(503, "AGENT_UNAVAILABLE", "Local agent is unavailable", retryable);

interface Grant {
  uploadId: string;
  uploadUrl: string;
  requiredHeaders: Record<string, string>;
  maxSizeBytes: number;
}

/**
 * `assets.uploadViewpointImage`: reads a capture from the agent (hash-checked), creates an
 * ISSUE_EVIDENCE upload intent and PUTs the bytes to the presigned URL. The bytes and the
 * URL never reach the renderer.
 */
export function createViewpointUploadHandler(options: ViewpointUploadOptions): BridgeHandler {
  const clock = options.clock ?? systemClock;
  const log = options.log ?? (() => undefined);
  const newKey = options.newKey ?? randomUUID;
  const running = new Map<AbortController, string>();

  options.subscribeAbort?.((sessionId) => {
    for (const [controller, owner] of [...running]) {
      if (sessionId === undefined || owner === sessionId) controller.abort();
    }
  });

  const createIntent = async (command: BridgeCommand, token: string, projectId: string, body: Record<string, unknown>, signal: AbortSignal) => {
    const request = buildBackendRequest(
      { ...command, method: "shared.createUploadIntent", payload: { path: { projectId }, body } },
      {
        baseUrl: options.backend.baseUrl,
        accessToken: token,
        idempotencyKey: newKey(),
        ...(options.backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: options.backend.allowInsecureLoopback } : {}),
      },
    );
    const response = await options.backend.fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "error",
      signal,
    });
    if (response.status === 200 || response.status === 201 || response.status >= 400) {
      return { status: response.status, body: await readSmallJson(response) };
    }
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, body: undefined };
  };

  const run = async (command: BridgeCommand, controller: AbortController, aborted: Promise<"ABORTED">): Promise<HandlerOutcome> => {
    const { signal } = controller;
    const { projectId, viewpointId } = command.payload;
    if (
      Object.keys(command.payload).some((k) => k !== "projectId" && k !== "viewpointId") ||
      typeof projectId !== "string" ||
      typeof viewpointId !== "string" ||
      !UUID.test(projectId) ||
      !UUID.test(viewpointId)
    ) {
      return fail(400, "VALIDATION_FAILED", "Command failed validation");
    }
    const token = options.backend.getAccessToken();
    if (token === undefined || token === "") return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    const channel = options.channel();
    if (options.agentState() !== "READY" || !channel) return unavailable(true);

    const read = await Promise.race([readImage(channel, projectId, viewpointId, () => signal.aborted), aborted]);
    if (read === "ABORTED" || signal.aborted) throw new Error("aborted");
    if (!read.ok) {
      switch (read.outcome) {
        case "ERROR":
          if (read.code === "NOT_FOUND") return fail(404, "NOT_FOUND", "Viewpoint not found");
          if (read.code === "INVALID_REQUEST") return fail(400, "VALIDATION_FAILED", "Command failed validation");
          return unavailable(read.code === "DEADLINE_EXCEEDED" || read.code === "BACKPRESSURE");
        case "INVALID":
          return fail(502, "INVALID", "Image failed verification");
        case "VIOLATION":
          return unavailable(false);
        default:
          return unavailable(true);
      }
    }

    const intent = {
      fileName: `viewpoint-${viewpointId}.png`,
      mimeType: "image/png",
      sizeBytes: read.bytes.length,
      sha256: read.sha256,
      purpose: "ISSUE_EVIDENCE",
    };
    if (read.bytes.length === 0 || !validate("upload-intent", intent).ok) return fail(502, "INVALID", "Image failed verification");

    const created = await createIntent(command, token, projectId, intent, signal);
    if (signal.aborted) throw new Error("aborted");
    if (created.status >= 400 && created.status < 500) return rejected(created.status, backendErrorCode(created.body));
    if ((created.status !== 200 && created.status !== 201) || !validate("upload-grant", created.body).ok) return transport();
    const grant = created.body as Grant;
    if (!isAllowedUploadUrl(grant.uploadUrl)) return rejected(422, "UPLOAD_URL_REJECTED");
    if (read.bytes.length > grant.maxSizeBytes) return rejected(422, "UPLOAD_TOO_LARGE");

    const response = await options.fetch(grant.uploadUrl, {
      method: "PUT",
      headers: { ...grant.requiredHeaders },
      body: new Blob([new Uint8Array(read.bytes)]),
      redirect: "error",
      credentials: "omit",
      signal,
    });
    await response.body?.cancel().catch(() => undefined);
    if (signal.aborted) throw new Error("aborted");
    if (response.status >= 400 && response.status < 500) return rejected(response.status, "STORAGE_REJECTED");
    if (response.status < 200 || response.status >= 300) return transport();
    log(`Viewpoint upload completed uploadId=${grant.uploadId} sizeBytes=${read.bytes.length}`);
    return { ok: true, statusCode: 200, result: { uploadId: grant.uploadId, sha256: read.sha256, sizeBytes: read.bytes.length } };
  };

  return async (command) => {
    const controller = new AbortController();
    running.set(controller, command.rendererSessionId);
    let expired = false;
    const aborted = new Promise<"ABORTED">((resolve) => controller.signal.addEventListener("abort", () => resolve("ABORTED"), { once: true }));
    const timer = clock.setTimeout(() => {
      expired = true;
      controller.abort();
    }, Math.max(0, effectiveDeadline(command.timeoutMs, true) - UPLOAD_DEADLINE_MARGIN_MS));
    try {
      const outcome = await run(command, controller, aborted);
      if (!outcome.ok) log(`Viewpoint upload failed code=${outcome.error.code}`);
      return outcome;
    } catch (error) {
      if (controller.signal.aborted) {
        const outcome = expired ? deadline() : fail(499, "CANCELLED", "Request was cancelled");
        log("Viewpoint upload failed code=" + (outcome.ok ? "" : outcome.error.code));
        return outcome;
      }
      if (error instanceof BackendRequestError && error.code === "INVALID_PAYLOAD") {
        return fail(400, "VALIDATION_FAILED", "Command failed validation");
      }
      // Error text can embed the URL or headers; never forward or log it.
      log("Viewpoint upload failed code=UPLOAD_TRANSPORT_FAILED");
      return transport();
    } finally {
      clock.clearTimeout(timer);
      running.delete(controller);
    }
  };
}

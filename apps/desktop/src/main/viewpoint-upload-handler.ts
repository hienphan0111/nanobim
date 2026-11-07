import { randomUUID } from "node:crypto";
import { BackendRequestError, effectiveDeadline, systemClock } from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler, DeadlineClock, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import type { AgentState } from "@mach-bim/bridge-core";
import type { LocalAgentChannel } from "./agent-link.js";
import { UPLOAD_DEADLINE_MARGIN_MS, acceptGrant, fail, rejected, requestUploadIntent, transport } from "./upload-handler.js";
import type { UploadBackend } from "./upload-handler.js";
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
  backend: UploadBackend;
  /** Fetch for the presigned URL (`net.fetch`). It never receives an Authorization header. */
  fetch: (url: string, init: ViewpointPutInit) => Promise<Response>;
  clock?: DeadlineClock;
  newKey?: () => string;
  /** Registers an abort callback; called with a session id on session end, without one on sign-out. */
  subscribeAbort?: (abort: (rendererSessionId?: string) => void) => () => void;
  log?: (line: string) => void;
}

const deadline = () => fail(504, "DEADLINE_EXCEEDED", "Request deadline exceeded", true);
const unavailable = (retryable: boolean) => fail(503, "AGENT_UNAVAILABLE", "Local agent is unavailable", retryable);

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

    const created = await requestUploadIntent(options.backend, newKey(), command, token, projectId, intent, signal);
    if (signal.aborted) throw new Error("aborted");
    const accepted = acceptGrant(created, read.bytes.length);
    if (!accepted.ok) return accepted.outcome;
    const { grant } = accepted;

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

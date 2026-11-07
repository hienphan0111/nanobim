import { createHash } from "node:crypto";
import { BackendRequestError, buildBackendRequest, effectiveDeadline } from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import type { BackendFetch } from "./backend-forwarder.js";
import type { DownloadFetchInit } from "./export-handler.js";
import type { ViewpointImageAssets } from "./viewpoint-image-assets.js";

/** Answers this long before the bridge deadline so the renderer never sees a 504. */
export const VIEWPOINT_IMAGE_DEADLINE_MARGIN_MS = 2000;
export const MAX_VIEWPOINT_IMAGE_BYTES = 20 * 1024 * 1024;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_JSON_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[a-f0-9]{64}$/;

export interface ViewpointImageDownloadInit extends DownloadFetchInit {
  credentials: "omit";
}

export interface ViewpointImageHandlerOptions {
  backend: {
    baseUrl: string;
    getAccessToken: () => string | undefined;
    /** Carries the user bearer. */
    fetch: BackendFetch;
    allowInsecureLoopback?: boolean;
  };
  /** Fetch for the presigned URL. It never receives an Authorization header. */
  fetch: (url: string, init: ViewpointImageDownloadInit) => Promise<Response>;
  images: Pick<ViewpointImageAssets, "register">;
  /** Registers an abort callback (sign-out, quit); returns its unsubscribe. */
  subscribeAbort?: (abort: () => void) => () => void;
  allowInsecureLoopback?: boolean;
  log?: (line: string) => void;
  maxBytes?: number;
}

const fail = (statusCode: number, code: string, message: string, retryable = false): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable },
});

const invalidImage = () => fail(502, "INVALID", "Image failed verification");
const invalidResponse = () => fail(502, "INVALID_RESPONSE", "Backend response is invalid");
const deadline = () => fail(504, "DEADLINE_EXCEEDED", "Request deadline exceeded", true);
const cancelled = () => fail(499, "CANCELLED", "Request was cancelled");

type BackendCall = { kind: "ok"; body: unknown } | { kind: "error"; outcome: HandlerOutcome };

function isAllowedDownloadUrl(raw: string, allowLoopback: boolean): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  return url.protocol === "https:" || (allowLoopback && url.protocol === "http:" && url.hostname === "127.0.0.1");
}

async function readJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) return undefined;
  const text = await response.text();
  if (text.length > MAX_JSON_BYTES) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads the body, aborting at the first byte over `maxBytes`. */
async function readCapped(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | undefined> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return undefined;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const hasPngSignature = (bytes: Uint8Array): boolean =>
  bytes.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => bytes[i] === b);

/**
 * `assets.getViewpointImage`: getViewpoint, getSourceDownload of its image revision, a
 * hash- and signature-checked download of the presigned URL, then an app:// handle.
 * The presigned URL never leaves this function.
 */
export function createViewpointImageHandler(options: ViewpointImageHandlerOptions): BridgeHandler {
  const log = options.log ?? (() => undefined);
  const maxBytes = options.maxBytes ?? MAX_VIEWPOINT_IMAGE_BYTES;
  const running = new Set<AbortController>();
  options.subscribeAbort?.(() => {
    for (const controller of running) controller.abort();
  });

  const callBackend = async (
    command: BridgeCommand,
    method: "shared.getViewpoint" | "shared.getSourceDownload",
    path: Record<string, string>,
    token: string,
    signal: AbortSignal,
  ): Promise<BackendCall> => {
    const request = buildBackendRequest(
      { ...command, method, payload: { path } },
      {
        baseUrl: options.backend.baseUrl,
        accessToken: token,
        ...(options.backend.allowInsecureLoopback !== undefined
          ? { allowInsecureLoopback: options.backend.allowInsecureLoopback }
          : {}),
      },
    );
    const response = await options.backend.fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "error",
      signal,
    });
    if (response.status === 200) return { kind: "ok", body: await readJson(response) };
    const body = await readJson(response).catch(() => undefined);
    const status = response.status;
    if (method === "shared.getViewpoint" && status === 404) {
      return { kind: "error", outcome: fail(404, "NOT_FOUND", "Viewpoint not found") };
    }
    if (status >= 400 && status <= 599 && validate("error", body).ok) {
      const { code, message, correlationId, retryable } = body as {
        code: string;
        message: string;
        correlationId: string;
        retryable: boolean;
      };
      return { kind: "error", outcome: { ok: false, statusCode: status, error: { code, message, correlationId, retryable } } };
    }
    if (status === 401 || status === 403) return { kind: "error", outcome: fail(status, "FORBIDDEN", "Request was denied") };
    return { kind: "error", outcome: fail(502, "INVALID_RESPONSE", "Backend request failed", status >= 500) };
  };

  const run = async (command: BridgeCommand, signal: AbortSignal): Promise<HandlerOutcome> => {
    const token = options.backend.getAccessToken();
    if (token === undefined || token === "") return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    const { projectId, viewpointId } = command.payload;
    if (typeof projectId !== "string" || typeof viewpointId !== "string" || !UUID.test(projectId) || !UUID.test(viewpointId)) {
      return fail(400, "VALIDATION_FAILED", "Command failed validation");
    }

    const viewpoint = await callBackend(command, "shared.getViewpoint", { projectId, viewpointId }, token, signal);
    if (viewpoint.kind === "error") return viewpoint.outcome;
    if (!validate("viewpoint", viewpoint.body).ok) return invalidResponse();
    const record = viewpoint.body as { id: string; imageRevisionId: string; imageSha256: string; capturedAt: string };
    if (record.id !== viewpointId || !SHA256.test(record.imageSha256)) return invalidResponse();

    const grantCall = await callBackend(command, "shared.getSourceDownload", { projectId, revisionId: record.imageRevisionId }, token, signal);
    if (grantCall.kind === "error") return grantCall.outcome;
    if (!validate("download-grant", grantCall.body).ok) return invalidResponse();
    const grant = grantCall.body as { sourceRevisionId: string; downloadUrl: string };
    if (grant.sourceRevisionId !== record.imageRevisionId) return invalidResponse();
    if (!isAllowedDownloadUrl(grant.downloadUrl, options.allowInsecureLoopback === true)) return invalidResponse();

    const response = await options.fetch(grant.downloadUrl, { method: "GET", redirect: "error", credentials: "omit", signal });
    if (!response.ok || response.body === null) {
      await response.body?.cancel().catch(() => undefined);
      return fail(502, "DOWNLOAD_FAILED", "Download failed", true);
    }
    const bytes = await readCapped(response.body, maxBytes);
    if (bytes === undefined || bytes.length === 0) return invalidImage();
    if (!hasPngSignature(bytes)) return invalidImage();
    if (createHash("sha256").update(bytes).digest("hex") !== record.imageSha256) return invalidImage();
    if (signal.aborted) return cancelled();

    const { id, expiresAt } = options.images.register(bytes);
    return {
      ok: true,
      statusCode: 200,
      result: {
        viewpointId,
        mediaType: "image/png",
        sha256: record.imageSha256,
        byteLength: bytes.length,
        imageUrl: `app://mach-bim/__viewpoint-image/${id}`,
        expiresAt,
      },
    };
  };

  return async (command) => {
    const controller = new AbortController();
    running.add(controller);
    let expired = false;
    const waitMs = Math.max(0, effectiveDeadline(command.timeoutMs, false) - VIEWPOINT_IMAGE_DEADLINE_MARGIN_MS);
    const timer = setTimeout(() => {
      expired = true;
      controller.abort();
    }, waitMs);
    try {
      return await run(command, controller.signal);
    } catch (error) {
      if (expired) return deadline();
      if (controller.signal.aborted) return cancelled();
      if (error instanceof BackendRequestError && error.code === "INVALID_PAYLOAD") {
        return fail(400, "VALIDATION_FAILED", "Command failed validation");
      }
      // Error text can embed the presigned URL or headers; never forward or log it.
      log("assets.getViewpointImage failed");
      return fail(500, "INTERNAL", "Internal error", true);
    } finally {
      clearTimeout(timer);
      running.delete(controller);
    }
  };
}

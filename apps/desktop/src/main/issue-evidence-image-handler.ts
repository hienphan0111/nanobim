import { createHash } from "node:crypto";
import { BackendRequestError, buildBackendRequest, effectiveDeadline, validateCommandPayload } from "@mach-bim/bridge-core";
import type { BridgeHandler, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { isAllowedDownloadUrl, readSmallJson } from "./export-handler.js";
import { readCapped } from "./viewpoint-image-handler.js";
import type { ViewpointImageHandlerOptions } from "./viewpoint-image-handler.js";
import type { ImageMediaType, ViewpointImageAssets } from "./viewpoint-image-assets.js";

/** Answers this long before the bridge deadline so the renderer never sees a 504. */
export const ISSUE_EVIDENCE_IMAGE_DEADLINE_MARGIN_MS = 2000;
/** `issue-evidence-image.json` caps `byteLength` at the backend ISSUE_EVIDENCE limit. */
export const MAX_ISSUE_EVIDENCE_IMAGE_BYTES = 20 * 1024 * 1024;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

export interface IssueEvidenceImageHandlerOptions extends Omit<ViewpointImageHandlerOptions, "images"> {
  images: Pick<ViewpointImageAssets, "register">;
}

const fail = (statusCode: number, code: string, message: string, retryable = false): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable },
});

const validation = () => fail(400, "VALIDATION_FAILED", "Command failed validation");
const invalidImage = () => fail(502, "INVALID", "Image failed verification");
const invalidResponse = () => fail(502, "INVALID_RESPONSE", "Backend response is invalid");

const startsWith = (bytes: Uint8Array, sig: number[]): boolean => bytes.length >= sig.length && sig.every((b, i) => bytes[i] === b);

/** The media type comes from the magic bytes only; anything but PNG or JPEG is undefined. */
export function sniffEvidenceMediaType(bytes: Uint8Array): ImageMediaType | undefined {
  if (startsWith(bytes, PNG_SIGNATURE)) return "image/png";
  if (startsWith(bytes, JPEG_SIGNATURE)) return "image/jpeg";
  return undefined;
}

/**
 * `assets.getIssueEvidenceImage`: getSourceDownload of the revision (the server enforces access),
 * a hash- and signature-checked download of the presigned URL, then an app:// handle. The URL never
 * leaves this function. Whether the revision belongs to the issue is the backend's rule, not checked here.
 */
export function createIssueEvidenceImageHandler(options: IssueEvidenceImageHandlerOptions): BridgeHandler {
  const log = options.log ?? (() => undefined);
  const maxBytes = Math.min(options.maxBytes ?? MAX_ISSUE_EVIDENCE_IMAGE_BYTES, MAX_ISSUE_EVIDENCE_IMAGE_BYTES);
  const running = new Set<AbortController>();
  options.subscribeAbort?.(() => {
    for (const controller of running) controller.abort();
  });

  const run = async (
    command: Parameters<BridgeHandler>[0],
    signal: AbortSignal,
    abortedOutcome: () => HandlerOutcome,
  ): Promise<HandlerOutcome> => {
    const token = options.backend.getAccessToken();
    if (token === undefined || token === "") return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    if (!validateCommandPayload(command).ok) return validation();
    const { projectId, sourceRevisionId } = command.payload as { projectId: string; sourceRevisionId: string };

    const request = buildBackendRequest(
      { ...command, method: "shared.getSourceDownload", payload: { path: { projectId, revisionId: sourceRevisionId } } },
      {
        baseUrl: options.backend.baseUrl,
        accessToken: token,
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
    if (response.status !== 200) {
      const body = await readSmallJson(response).catch(() => undefined);
      const status = response.status;
      if (status >= 400 && status <= 599 && validate("error", body).ok) {
        const { code, message, correlationId, retryable } = body as { code: string; message: string; correlationId: string; retryable: boolean };
        return { ok: false, statusCode: status, error: { code, message, correlationId, retryable } };
      }
      if (status === 401 || status === 403) return fail(status, "FORBIDDEN", "Request was denied");
      if (status === 404) return fail(404, "NOT_FOUND", "Evidence image not found");
      return fail(502, "INVALID_RESPONSE", "Backend request failed", status >= 500);
    }
    const body = await readSmallJson(response);
    if (!validate("download-grant", body).ok) return invalidResponse();
    const grant = body as { sourceRevisionId: string; downloadUrl: string; sha256: string };
    if (grant.sourceRevisionId !== sourceRevisionId) return invalidResponse();
    if (!isAllowedDownloadUrl(grant.downloadUrl, options.allowInsecureLoopback === true)) return invalidResponse();

    const download = await options.fetch(grant.downloadUrl, { method: "GET", redirect: "error", credentials: "omit", signal });
    if (!download.ok || download.body === null) {
      await download.body?.cancel().catch(() => undefined);
      return fail(502, "DOWNLOAD_FAILED", "Download failed", true);
    }
    const bytes = await readCapped(download.body, maxBytes);
    if (bytes === undefined || bytes.length === 0) return invalidImage();
    const mediaType = sniffEvidenceMediaType(bytes);
    if (mediaType === undefined) return invalidImage();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== grant.sha256) return invalidImage();
    if (signal.aborted) return abortedOutcome();

    const { id, expiresAt } = options.images.register(bytes, mediaType);
    return {
      ok: true,
      statusCode: 200,
      result: {
        sourceRevisionId,
        mediaType,
        sha256,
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
    const waitMs = Math.max(0, effectiveDeadline(command.timeoutMs, false) - ISSUE_EVIDENCE_IMAGE_DEADLINE_MARGIN_MS);
    const timer = setTimeout(() => {
      expired = true;
      controller.abort();
    }, waitMs);
    const abortedOutcome = () =>
      expired ? fail(504, "DEADLINE_EXCEEDED", "Request deadline exceeded", true) : fail(499, "CANCELLED", "Request was cancelled");
    try {
      return await run(command, controller.signal, abortedOutcome);
    } catch (error) {
      if (controller.signal.aborted) return abortedOutcome();
      if (error instanceof BackendRequestError && error.code === "INVALID_PAYLOAD") return validation();
      // Error text can embed the presigned URL or headers; never forward or log it.
      log("assets.getIssueEvidenceImage failed");
      return fail(500, "INTERNAL", "Internal error", true);
    } finally {
      clearTimeout(timer);
      running.delete(controller);
    }
  };
}

import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { BackendRequestError, buildBackendRequest } from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { sanitizeFilename } from "@mach-bim/desktop-policy";
import type { BackendFetch } from "./backend-forwarder.js";

/** Default size cap; downloads larger than the configured cap are aborted. */
export const MAX_EXPORT_BYTES = 2 * 1024 * 1024 * 1024;

export interface ExportTempFile {
  path: string;
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface ExportFs {
  /** Creates a new, exclusively-owned temp file inside `dir`. */
  openTemp(dir: string): Promise<ExportTempFile>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

export interface DownloadFetchInit {
  method: "GET";
  redirect: "error";
  signal: AbortSignal;
}

export interface AssetsExportOptions<W> {
  showSaveDialog: (
    window: W | undefined,
    options: { defaultPath: string },
  ) => Promise<{ canceled: boolean; filePath?: string }>;
  backend: {
    baseUrl: string;
    getAccessToken: () => string | undefined;
    /** Call for `getSourceDownload`; carries the user bearer. */
    fetch: BackendFetch;
    allowInsecureLoopback?: boolean;
  };
  /** Fetch for the signed URL. It never receives an Authorization header. */
  fetch: (url: string, init: DownloadFetchInit) => Promise<Response>;
  fs: ExportFs;
  getWindow: () => W | undefined;
  now?: () => number;
  /** Dev only: permits an `http://127.0.0.1` download URL. */
  allowInsecureLoopback?: boolean;
  log?: (line: string) => void;
  /** Size cap for the downloaded body; defaults to `MAX_EXPORT_BYTES`. */
  maxBytes?: number;
}

const MAX_GRANT_BYTES = 64 * 1024;

const fail = (statusCode: number, code: string, message: string, retryable = false): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable },
});

const invalidResponse = () => fail(502, "INVALID_RESPONSE", "Download grant is invalid");
const internal = () => fail(500, "INTERNAL", "Internal error", true);

interface Grant {
  sourceRevisionId: string;
  downloadUrl: string;
  expiresAt: string;
  sha256: string;
}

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

async function readSmallJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_GRANT_BYTES) return undefined;
  const text = await response.text();
  if (text.length > MAX_GRANT_BYTES) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type Streamed = { kind: "ok"; sha256: string } | { kind: "too-large" };

async function streamToTemp(body: ReadableStream<Uint8Array>, temp: ExportTempFile, maxBytes: number): Promise<Streamed> {
  const hash = createHash("sha256");
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return { kind: "too-large" };
      hash.update(value);
      await temp.write(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { kind: "ok", sha256: hash.digest("hex") };
}

/**
 * Exports a source revision: signed grant from the backend, user-chosen save path, streamed and
 * hash-verified download into a temp file beside it, then an atomic rename. The signed URL stays in main.
 */
export function createAssetsExportHandler<W>(options: AssetsExportOptions<W>): BridgeHandler {
  const busySessions = new Set<string>();
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const maxBytes = options.maxBytes ?? MAX_EXPORT_BYTES;

  const fetchGrant = async (command: BridgeCommand, token: string, ids: { projectId: string; assetRevisionId: string }) => {
    const request = buildBackendRequest(
      {
        ...command,
        method: "shared.getSourceDownload",
        payload: { path: { projectId: ids.projectId, revisionId: ids.assetRevisionId } },
      },
      {
        baseUrl: options.backend.baseUrl,
        accessToken: token,
        ...(options.backend.allowInsecureLoopback !== undefined
          ? { allowInsecureLoopback: options.backend.allowInsecureLoopback }
          : {}),
      },
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), command.timeoutMs);
    try {
      const response = await options.backend.fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: "error",
        signal: controller.signal,
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return { status: response.status } as const;
      }
      return { status: 200, body: await readSmallJson(response) } as const;
    } finally {
      clearTimeout(timer);
    }
  };

  const run = async (command: BridgeCommand): Promise<HandlerOutcome> => {
    const token = options.backend.getAccessToken();
    if (token === undefined || token === "") return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    const projectId = command.payload["projectId"];
    const assetRevisionId = command.payload["assetRevisionId"];
    if (typeof projectId !== "string" || typeof assetRevisionId !== "string") {
      return fail(400, "VALIDATION_FAILED", "Command failed validation");
    }

    let fetched;
    try {
      fetched = await fetchGrant(command, token, { projectId, assetRevisionId });
    } catch (error) {
      if (error instanceof BackendRequestError && error.code === "INVALID_PAYLOAD") {
        return fail(400, "VALIDATION_FAILED", "Command failed validation");
      }
      // Error text can embed the URL or headers; never forward it.
      return internal();
    }
    if (fetched.status !== 200) {
      if (fetched.status === 401 || fetched.status === 403) return fail(fetched.status, "FORBIDDEN", "Download was denied");
      if (fetched.status === 404) return fail(404, "NOT_FOUND", "Revision not found");
      return fail(502, "INVALID_RESPONSE", "Backend request failed", fetched.status >= 500);
    }
    if (!validate("download-grant", fetched.body).ok) return invalidResponse();
    const grant = fetched.body as Grant;
    if (grant.sourceRevisionId !== assetRevisionId) return invalidResponse();
    if (!isAllowedDownloadUrl(grant.downloadUrl, options.allowInsecureLoopback === true)) return invalidResponse();
    const expiresAt = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expiresAt)) return invalidResponse();
    if (expiresAt <= now()) return fail(409, "GRANT_EXPIRED", "Download grant has expired", true);

    const picked = await options.showSaveDialog(options.getWindow(), { defaultPath: sanitizeFilename(assetRevisionId) });
    const target = picked.filePath;
    if (picked.canceled || target === undefined || target === "") {
      return { ok: true, statusCode: 200, result: { cancelled: true, saved: false } };
    }

    let temp: ExportTempFile | undefined;
    let outcome: HandlerOutcome;
    try {
      const controller = new AbortController();
      const response = await options.fetch(grant.downloadUrl, { method: "GET", redirect: "error", signal: controller.signal });
      if (!response.ok || response.body === null) {
        await response.body?.cancel().catch(() => undefined);
        return fail(502, "DOWNLOAD_FAILED", "Download failed", true);
      }
      temp = await options.fs.openTemp(dirname(target));
      const streamed = await streamToTemp(response.body, temp, maxBytes);
      if (streamed.kind === "too-large") {
        controller.abort();
        outcome = fail(413, "IPC_LIMIT_EXCEEDED", "Download exceeds the size limit");
      } else if (streamed.sha256 !== grant.sha256) {
        outcome = fail(502, "CHECKSUM_MISMATCH", "Downloaded file failed verification");
      } else {
        await temp.close();
        await options.fs.rename(temp.path, target);
        return { ok: true, statusCode: 200, result: { cancelled: false, saved: true } };
      }
    } catch {
      log("Export failed");
      outcome = fail(502, "DOWNLOAD_FAILED", "Download failed", true);
    }
    if (temp) {
      const stale = temp;
      await stale.close().catch(() => undefined);
      await options.fs.unlink(stale.path).catch(() => undefined);
    }
    return outcome;
  };

  return async (command) => {
    const session = command.rendererSessionId;
    if (busySessions.has(session)) {
      return fail(429, "IPC_LIMIT_EXCEEDED", "An export is already in progress", true);
    }
    busySessions.add(session);
    try {
      return await run(command);
    } catch {
      log("Export failed");
      return internal();
    } finally {
      busySessions.delete(session);
    }
  };
}

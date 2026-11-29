import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { BackendRequestError, buildBackendRequest, effectiveDeadline, systemClock } from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler, DeadlineClock, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { sanitizeFilename } from "@mach-bim/desktop-policy";
import type { BackendFetch } from "./backend-forwarder.js";
import { exportMessages } from "./messages.js";

/** The handler answers this long before the bridge deadline so the renderer never sees a 504. */
export const EXPORT_DEADLINE_MARGIN_MS = 2000;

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

export interface ExportDrain {
  /** Number of exports still running. */
  running(): number;
  /** Aborts every running export and resolves once each finished its cleanup. */
  abortAll(): Promise<void>;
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
  /** Timer for the early-return point; defaults to the system clock. */
  clock?: DeadlineClock;
  /** Native OS notification for the outcome of an export that outlived its bridge call. */
  notify?: (notification: { body: string }) => void;
  /** Registers an abort callback (sign-out, quit); returns its unsubscribe. */
  subscribeAbort?: (abort: () => void) => () => void;
  /** Receives the drain used on quit. */
  registerDrain?: (drain: ExportDrain) => void;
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

/** True for an `https` URL without credentials, or `http://127.0.0.1` when loopback is allowed (dev only). */
export function isAllowedDownloadUrl(raw: string, allowLoopback: boolean): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  return url.protocol === "https:" || (allowLoopback && url.protocol === "http:" && url.hostname === "127.0.0.1");
}

/** Parses a JSON body of at most 64 KiB; undefined when larger or malformed. */
export async function readSmallJson(response: Response): Promise<unknown> {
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

export async function streamToTemp(body: ReadableStream<Uint8Array>, temp: ExportTempFile, maxBytes: number): Promise<Streamed> {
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

/** Localized failure reason by error code; any other code gets `exportMessages.failed`. */
const FAILURE_REASONS: Readonly<Record<string, string>> = {
  CHECKSUM_MISMATCH: exportMessages.checksumMismatch,
  GRANT_EXPIRED: exportMessages.grantExpired,
  DOWNLOAD_FAILED: exportMessages.network,
};

const isSaved = (result: unknown): boolean =>
  typeof result === "object" && result !== null && "saved" in result && result.saved === true;

/**
 * Exports a source revision: signed grant from the backend, user-chosen save path, streamed and
 * hash-verified download into a temp file beside it, then an atomic rename. The signed URL stays in main.
 */
export function createAssetsExportHandler<W>(options: AssetsExportOptions<W>): BridgeHandler {
  const busySessions = new Set<string>();
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const maxBytes = options.maxBytes ?? MAX_EXPORT_BYTES;

  const fetchGrant = async (command: BridgeCommand, token: string, ids: { projectId: string; assetRevisionId: string }, signal: AbortSignal) => {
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
    const onAbort = () => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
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
      signal.removeEventListener("abort", onAbort);
    }
  };

  const run = async (command: BridgeCommand, signal: AbortSignal, progress: { fileName?: string }): Promise<HandlerOutcome> => {
    const token = options.backend.getAccessToken();
    if (token === undefined || token === "") return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    const projectId = command.payload["projectId"];
    const assetRevisionId = command.payload["assetRevisionId"];
    if (typeof projectId !== "string" || typeof assetRevisionId !== "string") {
      return fail(400, "VALIDATION_FAILED", "Command failed validation");
    }

    let fetched;
    try {
      fetched = await fetchGrant(command, token, { projectId, assetRevisionId }, signal);
    } catch (error) {
      if (signal.aborted) return fail(499, "CANCELLED", "Export was cancelled");
      if (error instanceof BackendRequestError && error.code === "INVALID_PAYLOAD") {
        return fail(400, "VALIDATION_FAILED", "Command failed validation");
      }
      // Error text can embed the URL or headers; never forward it.
      return internal();
    }
    // A late grant response after sign-out or quit is ignored.
    if (signal.aborted) return fail(499, "CANCELLED", "Export was cancelled");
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

    if (signal.aborted) return fail(499, "CANCELLED", "Export was cancelled");
    const picked = await options.showSaveDialog(options.getWindow(), { defaultPath: sanitizeFilename(assetRevisionId) });
    const target = picked.filePath;
    if (picked.canceled || target === undefined || target === "") {
      return { ok: true, statusCode: 200, result: { cancelled: true, saved: false } };
    }
    progress.fileName = basename(target);
    if (signal.aborted) return fail(499, "CANCELLED", "Export was cancelled");

    let temp: ExportTempFile | undefined;
    let outcome: HandlerOutcome;
    let cleanup: () => void = () => undefined;
    try {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      cleanup = () => signal.removeEventListener("abort", onAbort);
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
      } else if (signal.aborted) {
        outcome = fail(499, "CANCELLED", "Export was cancelled");
      } else {
        await temp.close();
        // close() flushes asynchronously; a cancel that landed meanwhile must not reach the target.
        if (signal.aborted) {
          outcome = fail(499, "CANCELLED", "Export was cancelled");
        } else {
          await options.fs.rename(temp.path, target);
          return { ok: true, statusCode: 200, result: { cancelled: false, saved: true } };
        }
      }
    } catch {
      if (signal.aborted) {
        outcome = fail(499, "CANCELLED", "Export was cancelled");
      } else {
        log("Export failed");
        outcome = fail(502, "DOWNLOAD_FAILED", "Download failed", true);
      }
    } finally {
      cleanup();
    }
    if (temp) {
      const stale = temp;
      await stale.close().catch(() => undefined);
      await options.fs.unlink(stale.path).catch(() => undefined);
    }
    return outcome;
  };

  const notifyOutcome = (outcome: HandlerOutcome, fileName: string | undefined, signal: AbortSignal): void => {
    // An aborted export (sign-out, quit) never notifies.
    if (signal.aborted || !options.notify) return;
    if (outcome.ok) {
      if (isSaved(outcome.result) && fileName !== undefined) options.notify({ body: exportMessages.saved(fileName) });
      return;
    }
    const code = outcome.error.code;
    const reason = Object.hasOwn(FAILURE_REASONS, code) ? FAILURE_REASONS[code]! : exportMessages.failed;
    options.notify({ body: fileName !== undefined ? `${exportMessages.failedPrefix(fileName)} ${reason}` : reason });
  };

  const running = new Map<string, { controller: AbortController; settled: Promise<unknown> }>();
  const abortAll = async (): Promise<void> => {
    const entries = [...running.values()];
    for (const entry of entries) entry.controller.abort();
    await Promise.all(entries.map((entry) => entry.settled));
  };
  options.subscribeAbort?.(() => {
    for (const entry of running.values()) entry.controller.abort();
  });
  options.registerDrain?.({ running: () => running.size, abortAll });
  const clock = options.clock ?? systemClock;

  return async (command) => {
    const session = command.rendererSessionId;
    if (busySessions.has(session)) {
      return fail(429, "IPC_LIMIT_EXCEEDED", "An export is already in progress", true);
    }
    busySessions.add(session);
    const controller = new AbortController();
    const progress: { fileName?: string } = {};
    const task: Promise<HandlerOutcome> = run(command, controller.signal, progress).catch(() => {
      log("Export failed");
      return internal();
    });
    const settled = task.finally(() => {
      busySessions.delete(session);
      running.delete(session);
    });
    running.set(session, { controller, settled });

    const waitMs = Math.max(0, effectiveDeadline(command.timeoutMs, true) - EXPORT_DEADLINE_MARGIN_MS);
    let timer: unknown;
    const early = new Promise<"running">((resolve) => {
      timer = clock.setTimeout(() => resolve("running"), waitMs);
    });
    const first = await Promise.race([settled, early]);
    if (first !== "running") {
      clock.clearTimeout(timer);
      return first;
    }
    void settled.then((outcome) => notifyOutcome(outcome, progress.fileName, controller.signal));
    return fail(409, "EXPORT_IN_PROGRESS", exportMessages.inProgress);
  };
}

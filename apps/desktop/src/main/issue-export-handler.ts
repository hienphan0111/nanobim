import { dirname } from "node:path";
import { effectiveDeadline } from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import type { BackendFetch } from "./backend-forwarder.js";
import { EXPORT_DEADLINE_MARGIN_MS, readSmallJson, streamToTemp } from "./export-handler.js";
import type { ExportFs, ExportTempFile } from "./export-handler.js";

/** The CSV is capped well below the asset cap; larger bodies abort the download. */
export const MAX_ISSUE_EXPORT_BYTES = 20 * 1024 * 1024;

const DEFAULT_FILENAME = "issues.csv";
const API_PREFIX = "/v2";
/** Query keys of the `exportIssues` contract; anything else never reaches the URL. */
const QUERY_KEYS = ["q", "status", "discipline", "assigneeId", "severity", "overdue", "sourceRevisionId", "createdBy", "awaitingMyReview"] as const;

export interface IssueExportOptions<W> {
  showSaveDialog: (
    window: W | undefined,
    options: { defaultPath: string; filters: { name: string; extensions: string[] }[] },
  ) => Promise<{ canceled: boolean; filePath?: string }>;
  backend: {
    baseUrl: string;
    getAccessToken: () => string | undefined;
    fetch: BackendFetch;
    allowInsecureLoopback?: boolean;
  };
  fs: ExportFs;
  getWindow: () => W | undefined;
  /** Registers an abort callback (sign-out, quit); returns its unsubscribe. */
  subscribeAbort?: (abort: () => void) => () => void;
  log?: (line: string) => void;
  /** Size cap for the CSV body; defaults to `MAX_ISSUE_EXPORT_BYTES`. */
  maxBytes?: number;
}

type ErrorExtra = Partial<Extract<HandlerOutcome, { ok: false }>["error"]>;

const fail = (statusCode: number, code: string, message: string, retryable = false, extra: ErrorExtra = {}): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable, ...extra },
});

const validation = () => fail(400, "VALIDATION_FAILED", "Command failed validation");
const cancelled = () => fail(499, "CANCELLED", "Export was cancelled");
const deadlineExceeded = () => fail(504, "DEADLINE_EXCEEDED", "Request deadline exceeded", true);

/** Reduces a `Content-Disposition` filename to a safe basename that ends in `.csv`. */
export function exportFilename(header: string | null): string {
  if (header === null) return DEFAULT_FILENAME;
  let raw: string | undefined;
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header);
  if (star?.[1] !== undefined) {
    try {
      raw = decodeURIComponent(star[1].trim());
    } catch {
      raw = undefined;
    }
  }
  if (raw === undefined) {
    const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(header);
    raw = (plain?.[1] ?? plain?.[2])?.trim();
  }
  if (raw === undefined) return DEFAULT_FILENAME;
  const base = raw.split(/[\\/]/).pop() ?? "";
  if (!/^[A-Za-z0-9._-]+$/.test(base) || !/\.csv$/i.test(base) || base.startsWith(".") || base.includes("..")) return DEFAULT_FILENAME;
  return base;
}

function buildUrl(baseUrl: string, allowLoopback: boolean, projectId: string, query: Record<string, unknown>): string | undefined {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return undefined;
  }
  const loopback = allowLoopback && base.protocol === "http:" && base.hostname === "127.0.0.1";
  if (base.protocol !== "https:" && !loopback) return undefined;
  if (base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "") return undefined;
  const parts: string[] = [];
  for (const key of QUERY_KEYS) {
    const value = query[key];
    if (value === undefined) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  const prefix = basePath.endsWith(API_PREFIX) ? basePath : `${basePath}${API_PREFIX}`;
  const url = new URL(`${prefix}/projects/${encodeURIComponent(projectId)}/issues/export${parts.length === 0 ? "" : `?${parts.join("&")}`}`, base.origin);
  return url.origin === base.origin ? url.toString() : undefined;
}

/** Maps a non-2xx backend response to an error frame, keeping code, details and message. */
async function mapBackendError(response: Response): Promise<HandlerOutcome> {
  const body = await readSmallJson(response);
  const status = response.status;
  if (validate("error", body).ok) {
    const { code, message, correlationId, retryable, fieldErrors, details } = body as {
      code: string;
      message: string;
      correlationId?: string;
      retryable?: boolean;
      fieldErrors?: { path: string; code: string; message: string }[];
      details?: Record<string, unknown>;
    };
    return fail(status, code, message, retryable ?? false, {
      ...(correlationId !== undefined ? { correlationId } : {}),
      ...(fieldErrors !== undefined ? { fieldErrors } : {}),
      ...(details !== undefined ? { details } : {}),
    });
  }
  if (status === 401 || status === 403) return fail(status, "FORBIDDEN", "Export was denied");
  if (status === 404) return fail(404, "NOT_FOUND", "Project not found");
  return fail(502, "INVALID_RESPONSE", "Backend request failed", status >= 500);
}

/**
 * Exports the filtered issue list as CSV: the backend call comes first, the save dialog only opens once
 * a 2xx arrives, then the body is streamed to a temp file beside the target and renamed atomically.
 * Neither the bearer nor the chosen path is ever part of the result.
 */
export function createIssueExportHandler<W>(options: IssueExportOptions<W>): BridgeHandler {
  const busy = new Set<string>();
  const running = new Set<AbortController>();
  const log = options.log ?? (() => undefined);
  const maxBytes = options.maxBytes ?? MAX_ISSUE_EXPORT_BYTES;
  options.subscribeAbort?.(() => {
    for (const controller of running) controller.abort();
  });

  const run = async (command: BridgeCommand, controller: AbortController): Promise<HandlerOutcome> => {
    const token = options.backend.getAccessToken();
    if (token === undefined || token === "") return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    if (!validate("desktop-command", command).ok) return validation();
    const { projectId, query } = command.payload as { projectId: string; query: Record<string, unknown> };
    const url = buildUrl(options.backend.baseUrl, options.backend.allowInsecureLoopback === true, projectId, query);
    if (url === undefined) return validation();

    // One budget covers fetch, dialog and download: the dispatcher answers DEADLINE_EXCEEDED once the bridge
    // deadline passes, so nothing may be written after it and the handler answers just before it.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(0, effectiveDeadline(command.timeoutMs, false) - EXPORT_DEADLINE_MARGIN_MS));
    const stopped = () => (timedOut ? deadlineExceeded() : cancelled());
    let temp: ExportTempFile | undefined;
    let outcome: HandlerOutcome;
    try {
      const response = await options.backend.fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "text/csv" },
        body: undefined,
        redirect: "error",
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        return stopped();
      }
      if (response.status < 200 || response.status > 299) return await mapBackendError(response);
      const body = response.body;
      if (body === null) return fail(502, "INVALID_RESPONSE", "Backend request failed");

      const picked = await options.showSaveDialog(options.getWindow(), {
        defaultPath: exportFilename(response.headers.get("content-disposition")),
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      const target = picked.filePath;
      if (picked.canceled || target === undefined || target === "") {
        await body.cancel().catch(() => undefined);
        return { ok: true, statusCode: 200, result: { cancelled: true, saved: false } };
      }
      if (controller.signal.aborted) {
        await body.cancel().catch(() => undefined);
        return stopped();
      }

      temp = await options.fs.openTemp(dirname(target));
      const streamed = await streamToTemp(body, temp, maxBytes);
      if (streamed.kind === "too-large") {
        controller.abort();
        outcome = fail(413, "IPC_LIMIT_EXCEEDED", "Export exceeds the size limit");
      } else if (controller.signal.aborted) {
        outcome = stopped();
      } else {
        await temp.close();
        if (controller.signal.aborted) {
          outcome = stopped();
        } else {
          await options.fs.rename(temp.path, target);
          return { ok: true, statusCode: 200, result: { cancelled: false, saved: true } };
        }
      }
    } catch {
      if (controller.signal.aborted && temp === undefined) return stopped();
      log("Issue export failed");
      outcome = controller.signal.aborted ? stopped() : fail(502, "DOWNLOAD_FAILED", "Download failed", true);
    } finally {
      clearTimeout(timer);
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
    if (busy.has(session)) return fail(409, "EXPORT_IN_PROGRESS", "An export is already in progress", true);
    busy.add(session);
    const controller = new AbortController();
    running.add(controller);
    try {
      return await run(command, controller);
    } catch {
      log("Issue export failed");
      return fail(500, "INTERNAL", "Internal error", true);
    } finally {
      busy.delete(session);
      running.delete(controller);
    }
  };
}

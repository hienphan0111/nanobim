import { createHash, randomUUID } from "node:crypto";
import { BackendRequestError, FileHandleError, buildBackendRequest, effectiveDeadline, systemClock } from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler, DeadlineClock, FileHandleRegistry, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import type { BackendFetch } from "./backend-forwarder.js";

/** The handler answers this long before the bridge deadline so the renderer never sees a 504. */
export const UPLOAD_DEADLINE_MARGIN_MS = 2000;

const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** A file stream; each `read()` starts again at byte 0. */
export interface UploadSource {
  fstat(): Promise<{ size: number }>;
  read(): AsyncIterable<Uint8Array> & { destroy(): void };
  close(): Promise<void>;
}

export interface UploadFs {
  open(path: string): Promise<UploadSource>;
}

export interface UploadPutInit {
  method: "PUT";
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array>;
  duplex: "half";
  redirect: "error";
  credentials: "omit";
  signal: AbortSignal;
}

export interface UploadBackend {
  baseUrl: string;
  getAccessToken: () => string | undefined;
  /** Call for `createUploadIntent`; carries the user bearer. */
  fetch: BackendFetch;
  allowInsecureLoopback?: boolean;
}

export interface AssetsUploadOptions {
  registry: Pick<FileHandleRegistry, "describe" | "revoke">;
  fs: UploadFs;
  backend: UploadBackend;
  /** Fetch for the presigned URL (`net.fetch`). It never receives an Authorization header. */
  fetch: (url: string, init: UploadPutInit) => Promise<Response>;
  clock?: DeadlineClock;
  newKey?: () => string;
  /** Registers an abort callback; called with a session id on session end, without one on sign-out. */
  subscribeAbort?: (abort: (rendererSessionId?: string) => void) => () => void;
  log?: (line: string) => void;
}

export const fail = (
  statusCode: number,
  code: string,
  message: string,
  retryable = false,
  backendCode?: string,
): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable, ...(backendCode !== undefined ? { details: { backendCode } } : {}) },
});

const handleInvalid = () => fail(410, "UPLOAD_HANDLE_INVALID", "The selected file is no longer available");
const fileChanged = () => fail(409, "UPLOAD_FILE_CHANGED", "The file changed while it was being read");
export const transport = () => fail(502, "UPLOAD_TRANSPORT_FAILED", "Upload failed", true);
export const rejected = (status: number, backendCode: string) => fail(status, "UPLOAD_REJECTED", "Upload was rejected", false, backendCode);

class FileChangedError extends Error {}

function isAllowedUploadUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

async function readSmallJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_ERROR_BODY_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  try {
    const text = await response.text();
    return text.length > MAX_ERROR_BODY_BYTES ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

const backendErrorCode = (body: unknown): string => {
  if (typeof body === "object" && body !== null && "code" in body && typeof body.code === "string" && body.code !== "") {
    return body.code.slice(0, 100);
  }
  return "UNKNOWN";
};

interface Hashed {
  sha256: string;
  bytes: number;
}

async function hashStream(stream: AsyncIterable<Uint8Array> & { destroy(): void }, signal: AbortSignal): Promise<Hashed> {
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      // Session end, sign-out or the deadline stops a long hash pass instead of reading to the end.
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      hash.update(chunk);
    }
  } finally {
    stream.destroy();
  }
  return { sha256: hash.digest("hex"), bytes };
}

export interface UploadGrant {
  uploadId: string;
  uploadUrl: string;
  requiredHeaders: Record<string, string>;
  maxSizeBytes: number;
}

/** Calls `shared.createUploadIntent` with a fresh idempotency key; the body is read only when it can be JSON. */
export async function requestUploadIntent(
  backend: UploadBackend,
  idempotencyKey: string,
  command: BridgeCommand,
  token: string,
  projectId: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ status: number; body?: unknown }> {
  const request = buildBackendRequest(
    { ...command, method: "shared.createUploadIntent", payload: { path: { projectId }, body } },
    {
      baseUrl: backend.baseUrl,
      accessToken: token,
      idempotencyKey,
      ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
    },
  );
  const response = await backend.fetch(request.url, {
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
  return { status: response.status };
}

/** Maps the intent response to a usable grant or to the outcome `assets.upload` answers. */
export function acceptGrant(created: { status: number; body?: unknown }, sizeBytes: number): { ok: true; grant: UploadGrant } | { ok: false; outcome: HandlerOutcome } {
  if (created.status >= 400 && created.status < 500) return { ok: false, outcome: rejected(created.status, backendErrorCode(created.body)) };
  if ((created.status !== 200 && created.status !== 201) || !validate("upload-grant", created.body).ok) return { ok: false, outcome: transport() };
  const grant = created.body as UploadGrant;
  if (!isAllowedUploadUrl(grant.uploadUrl)) return { ok: false, outcome: rejected(422, "UPLOAD_URL_REJECTED") };
  if (sizeBytes > grant.maxSizeBytes) return { ok: false, outcome: rejected(422, "UPLOAD_TOO_LARGE") };
  return { ok: true, grant };
}

/**
 * Uploads a picked file: hash pass, backend upload intent, then a streamed PUT to the presigned URL.
 * The file path, the URL and the bearer never leave main.
 */
export function createAssetsUploadHandler(options: AssetsUploadOptions): BridgeHandler {
  const clock = options.clock ?? systemClock;
  const log = options.log ?? (() => undefined);
  const newKey = options.newKey ?? randomUUID;
  const inFlightHandles = new Set<string>();
  const running = new Map<AbortController, string>();

  options.subscribeAbort?.((sessionId) => {
    for (const [controller, owner] of [...running]) {
      if (sessionId === undefined || owner === sessionId) controller.abort();
    }
  });

  const put = async (
    source: UploadSource,
    grant: UploadGrant,
    expected: Hashed,
    controller: AbortController,
  ): Promise<{ response: Response; changed: () => boolean; complete: () => boolean }> => {
    const stream = source.read();
    const iterator = stream[Symbol.asyncIterator]();
    const hash = createHash("sha256");
    let bytes = 0;
    let changed = false;
    let complete = false;
    const markChanged = (controllerLike: ReadableStreamDefaultController<Uint8Array>) => {
      changed = true;
      controllerLike.error(new FileChangedError());
      controller.abort();
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        const next = await iterator.next();
        if (next.done === true) {
          if (bytes !== expected.bytes || hash.digest("hex") !== expected.sha256) {
            markChanged(c);
            return;
          }
          complete = true;
          c.close();
          return;
        }
        bytes += next.value.byteLength;
        if (bytes > expected.bytes) {
          markChanged(c);
          return;
        }
        hash.update(next.value);
        c.enqueue(next.value);
      },
      async cancel() {
        await iterator.return?.();
        stream.destroy();
      },
    });
    try {
      const response = await options.fetch(grant.uploadUrl, {
        method: "PUT",
        headers: { ...grant.requiredHeaders },
        body,
        duplex: "half",
        redirect: "error",
        credentials: "omit",
        signal: controller.signal,
      });
      return { response, changed: () => changed, complete: () => complete };
    } catch (error) {
      if (changed) throw new FileChangedError();
      throw error;
    } finally {
      stream.destroy();
    }
  };

  const run = async (command: BridgeCommand, controller: AbortController): Promise<HandlerOutcome> => {
    const { signal } = controller;
    const { projectId, handleId, purpose } = command.payload;
    if (typeof projectId !== "string" || typeof handleId !== "string" || typeof purpose !== "string") {
      return fail(400, "VALIDATION_FAILED", "Command failed validation");
    }
    const token = options.backend.getAccessToken();
    if (token === undefined || token === "") return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");

    let info;
    try {
      info = options.registry.describe(handleId, command.rendererSessionId);
    } catch (error) {
      if (error instanceof FileHandleError) return handleInvalid();
      throw error;
    }
    if (inFlightHandles.has(handleId)) return handleInvalid();
    inFlightHandles.add(handleId);

    let source: UploadSource | undefined;
    try {
      source = await options.fs.open(info.absolutePath);
      const stat = await source.fstat();
      if (stat.size !== info.sizeBytes) return fileChanged();
      const first = await hashStream(source.read(), signal);
      if (first.bytes !== stat.size) return fileChanged();
      if (first.bytes === 0) return rejected(422, "VALIDATION_FAILED");
      if (signal.aborted) return transport();

      const intent = {
        fileName: info.filename,
        mimeType: info.mimeType,
        sizeBytes: first.bytes,
        sha256: first.sha256,
        purpose,
      };
      if (!validate("upload-intent", intent).ok) return rejected(422, "VALIDATION_FAILED");

      const created = await requestUploadIntent(options.backend, newKey(), command, token, projectId, intent, signal);
      if (signal.aborted) return transport();
      const accepted = acceptGrant(created, first.bytes);
      if (!accepted.ok) return accepted.outcome;
      const { grant } = accepted;

      const sent = await put(source, grant, first, controller);
      if (sent.changed()) {
        await sent.response.body?.cancel().catch(() => undefined);
        return fileChanged();
      }
      if (signal.aborted) {
        await sent.response.body?.cancel().catch(() => undefined);
        return transport();
      }
      await sent.response.body?.cancel().catch(() => undefined);
      const status = sent.response.status;
      if (status >= 400 && status < 500) return rejected(status, "STORAGE_REJECTED");
      if (status < 200 || status >= 300 || !sent.complete()) return transport();

      options.registry.revoke(handleId);
      log(`Upload completed uploadId=${grant.uploadId} sizeBytes=${first.bytes}`);
      return { ok: true, statusCode: 200, result: { uploadId: grant.uploadId, sha256: first.sha256, sizeBytes: first.bytes } };
    } catch (error) {
      if (error instanceof FileChangedError) return fileChanged();
      if (error instanceof BackendRequestError && error.code === "INVALID_PAYLOAD") {
        return fail(400, "VALIDATION_FAILED", "Command failed validation");
      }
      // Error text can embed the URL, headers or path; never forward it.
      return transport();
    } finally {
      inFlightHandles.delete(handleId);
      await source?.close().catch(() => undefined);
    }
  };

  return async (command) => {
    const controller = new AbortController();
    running.set(controller, command.rendererSessionId);
    const timer = clock.setTimeout(
      () => controller.abort(),
      Math.max(0, effectiveDeadline(command.timeoutMs, true) - UPLOAD_DEADLINE_MARGIN_MS),
    );
    try {
      const outcome = await run(command, controller);
      if (!outcome.ok) log(`Upload failed code=${outcome.error.code}`);
      return outcome;
    } catch {
      log("Upload failed code=UPLOAD_TRANSPORT_FAILED");
      return transport();
    } finally {
      clock.clearTimeout(timer);
      running.delete(controller);
    }
  };
}

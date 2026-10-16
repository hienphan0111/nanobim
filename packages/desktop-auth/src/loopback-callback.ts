import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export type LoopbackErrorCode =
  | "STATE_MISMATCH"
  | "AUTH_DENIED"
  | "AUTH_TIMEOUT"
  | "AUTH_CANCELLED"
  | "INVALID_CALLBACK";

export class LoopbackCallbackError extends Error {
  readonly code: LoopbackErrorCode;
  constructor(code: LoopbackErrorCode) {
    super(code);
    this.name = "LoopbackCallbackError";
    this.code = code;
  }
}

export interface LoopbackClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LoopbackCallbackOptions {
  expectedState: string;
  ttlMs?: number;
  path?: string;
  clock?: LoopbackClock;
}

export interface LoopbackCallback {
  redirectUri: string;
  result: Promise<{ code: string }>;
  cancel(): void;
}

const PAGE =
  '<!doctype html><html><head><meta charset="utf-8"><title>Sign-in</title></head>' +
  "<body><p>You can close this window and return to the application.</p></body></html>";

const defaultClock: LoopbackClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * One-shot OIDC redirect listener bound to 127.0.0.1 on a dynamic port.
 * Closes after the first callback, on TTL expiry, or on cancel().
 */
export async function startLoopbackCallback(opts: LoopbackCallbackOptions): Promise<LoopbackCallback> {
  const { expectedState, ttlMs = 120_000, path = "/callback", clock = defaultClock } = opts;

  let settled = false;
  let resolveResult!: (v: { code: string }) => void;
  let rejectResult!: (e: LoopbackCallbackError) => void;
  const result = new Promise<{ code: string }>((res, rej) => {
    resolveResult = res;
    rejectResult = rej;
  });
  // Avoid unhandled-rejection noise if the caller only awaits later.
  result.catch(() => undefined);

  let timer: unknown;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== path) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { allow: "GET", "content-type": "text/plain" }).end("Method not allowed");
      return;
    }
    if (settled) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const outcome =
      url.searchParams.has("error")
        ? new LoopbackCallbackError("AUTH_DENIED")
        : state !== expectedState
          ? new LoopbackCallbackError("STATE_MISMATCH")
          : !code
            ? new LoopbackCallbackError("INVALID_CALLBACK")
            : code;
    res
      .writeHead(outcome === code ? 200 : 400, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'",
      })
      .end(PAGE);
    finish(typeof outcome === "string" ? { code: outcome } : outcome);
  });

  function finish(outcome: { code: string } | LoopbackCallbackError): void {
    if (settled) return;
    settled = true;
    clock.clearTimeout(timer);
    server.close();
    // Drop keep-alive sockets after the in-flight response is flushed.
    server.closeIdleConnections();
    if (outcome instanceof LoopbackCallbackError) rejectResult(outcome);
    else resolveResult(outcome);
  }

  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rej);
      res();
    });
  });

  timer = clock.setTimeout(() => {
    finish(new LoopbackCallbackError("AUTH_TIMEOUT"));
    server.closeAllConnections();
  }, ttlMs);

  const { port } = server.address() as AddressInfo;
  return {
    redirectUri: `http://127.0.0.1:${port}${path}`,
    result,
    cancel: () => {
      finish(new LoopbackCallbackError("AUTH_CANCELLED"));
      server.closeAllConnections();
    },
  };
}

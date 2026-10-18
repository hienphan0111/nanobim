import { createServer, type ServerResponse } from "node:http";
import { authMessages } from "./messages.js";

export type LoopbackErrorCode =
  | "STATE_MISMATCH"
  | "AUTH_DENIED"
  | "AUTH_TIMEOUT"
  | "AUTH_CANCELLED"
  | "INVALID_CALLBACK";

export class LoopbackCallbackError extends Error {
  readonly code: LoopbackErrorCode;
  constructor(code: LoopbackErrorCode) {
    super(authMessages[code]);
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
  '<!doctype html><html lang="vi"><head><meta charset="utf-8">' +
  `<title>${authMessages.signInTitle}</title></head>` +
  `<body><p>${authMessages.callbackComplete}</p></body></html>`;

const defaultClock: LoopbackClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * One-shot OIDC redirect listener bound to 127.0.0.1 on a dynamic port.
 * Closes after the first matching-state callback, on TTL expiry, or on cancel().
 */
export async function startLoopbackCallback(
  opts: LoopbackCallbackOptions,
): Promise<LoopbackCallback> {
  const {
    expectedState,
    ttlMs = 120_000,
    path = "/callback",
    clock = defaultClock,
  } = opts;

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
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res
        .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
        .end(authMessages.badRequest);
      return;
    }
    if (url.pathname !== path) {
      res
        .writeHead(404, { "content-type": "text/plain; charset=utf-8" })
        .end(authMessages.notFound);
      return;
    }
    if (req.method !== "GET") {
      res
        .writeHead(405, {
          allow: "GET",
          "content-type": "text/plain; charset=utf-8",
        })
        .end(authMessages.methodNotAllowed);
      return;
    }
    if (settled) {
      res
        .writeHead(404, { "content-type": "text/plain; charset=utf-8" })
        .end(authMessages.notFound);
      return;
    }
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    let outcome: { code: string } | LoopbackCallbackError;
    if (state !== expectedState) {
      // Keep listening: a stray local request must not kill the real browser callback.
      res
        .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
        .end(authMessages.badRequest);
      return;
    } else if (url.searchParams.has("error"))
      outcome = new LoopbackCallbackError("AUTH_DENIED");
    else if (!code) outcome = new LoopbackCallbackError("INVALID_CALLBACK");
    else outcome = { code };
    res.writeHead(outcome instanceof LoopbackCallbackError ? 400 : 200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'",
    });
    finish(outcome, res);
    res.end(PAGE);
  });

  function finish(
    outcome: { code: string } | LoopbackCallbackError,
    response?: ServerResponse,
  ): void {
    if (settled) return;
    settled = true;
    clock.clearTimeout(timer);
    server.close();
    if (response) {
      // Flush the static page before dropping all connections, including partial requests.
      response.once("finish", () => server.closeAllConnections());
      response.once("close", () => server.closeAllConnections());
    } else {
      server.closeAllConnections();
    }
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
  }, ttlMs);

  const address = server.address();
  if (!address || typeof address === "string") {
    finish(new LoopbackCallbackError("INVALID_CALLBACK"));
    throw new LoopbackCallbackError("INVALID_CALLBACK");
  }
  return {
    redirectUri: `http://127.0.0.1:${address.port}${path}`,
    result,
    cancel: () => {
      finish(new LoopbackCallbackError("AUTH_CANCELLED"));
    },
  };
}

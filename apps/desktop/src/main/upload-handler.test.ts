import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION, FileHandleRegistry } from "@mach-bim/bridge-core";
import type { BridgeCommand } from "@mach-bim/bridge-core";
import { createAssetsUploadHandler } from "./upload-handler.js";
import type { UploadPutInit, UploadSource } from "./upload-handler.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const UPLOAD = "22222222-2222-4222-8222-222222222222";
const SENTINEL_URL = "https://storage.test/secret-sig?X-Amz-Signature=SENTINEL";
const TOKEN = "bearer-SENTINEL";
const PATH = "C:\\secret\\dir\\plan.pdf";
const BYTES = new TextEncoder().encode("hello upload");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const cmd = (handleId: string, session = "s1"): BridgeCommand => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: "r",
  rendererSessionId: session,
  method: "assets.upload",
  timeoutMs: 10_000,
  payload: { projectId: PROJECT, handleId, purpose: "DESIGN_DOCUMENT" },
});

const grantBody = (over: Record<string, unknown> = {}) => ({
  uploadId: UPLOAD,
  uploadUrl: SENTINEL_URL,
  method: "PUT",
  expiresAt: "2026-10-23T01:00:00Z",
  requiredHeaders: { "Content-Type": "application/pdf", "x-amz-meta": "a" },
  maxSizeBytes: 1000,
  ...over,
});
const json = (body: unknown, status = 201) => new Response(JSON.stringify(body), { status });

interface FakeFile {
  chunks: () => Uint8Array[];
  statSize?: number;
}

function setup(
  opts: {
    file?: FakeFile;
    handleSize?: number;
    intent?: () => Response;
    put?: (url: string, init: UploadPutInit) => Promise<Response>;
    token?: string | undefined;
  } = {},
) {
  let now = 1000;
  const registry = new FileHandleRegistry(() => now);
  const file = opts.file ?? { chunks: () => [BYTES] };
  const total = file.chunks().reduce((n, c) => n + c.byteLength, 0);
  const info = registry.register({
    absolutePath: PATH,
    filename: "plan.pdf",
    mimeType: "application/pdf",
    sizeBytes: opts.handleSize ?? total,
    rendererSessionId: "s1",
  });
  const streams = { opened: 0, destroyed: 0, closed: 0 };
  const source: UploadSource = {
    fstat: async () => ({ size: file.statSize ?? total }),
    read: () => {
      streams.opened++;
      const chunks = file.chunks();
      let destroyed = false;
      return {
        destroy: () => {
          if (!destroyed) streams.destroyed++;
          destroyed = true;
        },
        async *[Symbol.asyncIterator]() {
          for (const c of chunks) {
            if (destroyed) return;
            yield c;
          }
        },
      };
    },
    close: async () => {
      streams.closed++;
    },
  };
  const backendFetch = vi.fn(async (_url: string, _init: unknown) => opts.intent?.() ?? json(grantBody()));
  const drain = async (init: UploadPutInit) => {
    const reader = init.body.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  };
  const putFetch = vi.fn<(url: string, init: UploadPutInit) => Promise<Response>>(
    opts.put ??
      (async (_url, init) => {
        await drain(init);
        return new Response(null, { status: 200 });
      }),
  );
  const logs: string[] = [];
  let abort: ((id?: string) => void) | undefined;
  let key = 0;
  const handler = createAssetsUploadHandler({
    registry,
    fs: { open: vi.fn(async () => source) },
    backend: {
      baseUrl: "https://api.example",
      getAccessToken: () => ("token" in opts ? opts.token : TOKEN),
      fetch: backendFetch as never,
    },
    fetch: putFetch,
    newKey: () => `00000000-0000-4000-8000-${String(++key).padStart(12, "0")}`,
    log: (l) => logs.push(l),
    subscribeAbort: (a) => {
      abort = a;
      return () => undefined;
    },
  });
  return {
    handler,
    registry,
    info,
    backendFetch,
    putFetch,
    streams,
    logs,
    abort: (id?: string) => abort?.(id),
    expire: () => (now += 10 * 60_000),
  };
}

const noLeak = (value: unknown, logs: string[]) => {
  const text = JSON.stringify(value) + logs.join("\n");
  for (const s of ["SENTINEL", "storage.test", "secret", "plan.pdf\\", "C:\\"]) expect(text).not.toContain(s);
};

describe("assets.upload", () => {
  it("uploads and returns uploadId, sha256 and size without the URL", async () => {
    const t = setup();
    const out = await t.handler(cmd(t.info.handleId));
    expect(out).toEqual({ ok: true, statusCode: 200, result: { uploadId: UPLOAD, sha256: sha(BYTES), sizeBytes: BYTES.length } });
    const [url, init] = t.backendFetch.mock.calls[0]!;
    expect(url).toBe(`https://api.example/v2/projects/${PROJECT}/uploads`);
    const intent = init as { headers: Record<string, string>; body: string };
    expect(intent.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(intent.body)).toEqual({
      fileName: "plan.pdf",
      mimeType: "application/pdf",
      sizeBytes: BYTES.length,
      sha256: sha(BYTES),
      purpose: "DESIGN_DOCUMENT",
    });
    noLeak(out, t.logs);
    expect(t.logs.join("\n")).toContain(UPLOAD);
    expect(t.streams.closed).toBe(1);
    expect(t.streams.destroyed).toBe(t.streams.opened);
    expect(() => t.registry.describe(t.info.handleId, "s1")).toThrow();
  });

  it("PUTs exactly the required headers with no credentials and no redirects", async () => {
    const t = setup();
    await t.handler(cmd(t.info.handleId));
    const [url, init] = t.putFetch.mock.calls[0]!;
    expect(url).toBe(SENTINEL_URL);
    expect(init.method).toBe("PUT");
    expect(init.headers).toEqual({ "Content-Type": "application/pdf", "x-amz-meta": "a" });
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    expect(init.duplex).toBe("half");
  });

  it("uses a fresh Idempotency-Key per attempt and keeps the handle after a failure", async () => {
    const t = setup({ intent: () => json({ code: "X" }, 503) });
    const first = await t.handler(cmd(t.info.handleId));
    const second = await t.handler(cmd(t.info.handleId));
    expect(first).toMatchObject({ ok: false, statusCode: 502, error: { code: "UPLOAD_TRANSPORT_FAILED", retryable: true } });
    expect(second).toMatchObject({ ok: false, error: { code: "UPLOAD_TRANSPORT_FAILED" } });
    const keys = t.backendFetch.mock.calls.map(([, i]) => (i as { headers: Record<string, string> }).headers["Idempotency-Key"]);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[0]).not.toBe(keys[1]);
    expect(t.putFetch).not.toHaveBeenCalled();
  });

  describe("handle checks", () => {
    it("rejects unknown, foreign-session and expired handles before any backend call", async () => {
      const t = setup();
      const unknown = await t.handler(cmd("nope"));
      const foreign = await t.handler(cmd(t.info.handleId, "other"));
      t.expire();
      const expired = await t.handler(cmd(t.info.handleId));
      for (const out of [unknown, foreign, expired]) {
        expect(out).toMatchObject({ ok: false, statusCode: 410, error: { code: "UPLOAD_HANDLE_INVALID" } });
        noLeak(out, t.logs);
      }
      expect(t.backendFetch).not.toHaveBeenCalled();
    });

    it("rejects a second upload on a handle already in flight", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const t = setup({
        intent: () => json(grantBody()),
        put: async (_u, init) => {
          await gate;
          const reader = init.body.getReader();
          while (!(await reader.read()).done);
          return new Response(null, { status: 200 });
        },
      });
      const first = t.handler(cmd(t.info.handleId));
      await vi.waitFor(() => expect(t.putFetch).toHaveBeenCalled());
      expect(await t.handler(cmd(t.info.handleId))).toMatchObject({ ok: false, error: { code: "UPLOAD_HANDLE_INVALID" } });
      release();
      expect(await first).toMatchObject({ ok: true });
    });
  });

  describe("file changes", () => {
    it("fails when the stat size differs from the handle size", async () => {
      const t = setup({ handleSize: 5 });
      expect(await t.handler(cmd(t.info.handleId))).toMatchObject({ ok: false, statusCode: 409, error: { code: "UPLOAD_FILE_CHANGED" } });
      expect(t.backendFetch).not.toHaveBeenCalled();
      expect(t.streams.closed).toBe(1);
    });

    it("fails when bytes read differ from the stat size", async () => {
      const t = setup({ file: { chunks: () => [BYTES], statSize: BYTES.length }, handleSize: BYTES.length });
      const grown = setup({ file: { chunks: () => [BYTES, BYTES], statSize: BYTES.length }, handleSize: BYTES.length });
      expect(await t.handler(cmd(t.info.handleId))).toMatchObject({ ok: true });
      expect(await grown.handler(cmd(grown.info.handleId))).toMatchObject({ ok: false, error: { code: "UPLOAD_FILE_CHANGED" } });
      expect(grown.backendFetch).not.toHaveBeenCalled();
    });

    it.each([
      ["same-size content change", (): Uint8Array[] => [new TextEncoder().encode("HELLO upload")]],
      ["growth", (): Uint8Array[] => [BYTES, new Uint8Array(3)]],
      ["truncation", (): Uint8Array[] => [BYTES.subarray(0, 4)]],
    ])("aborts the PUT on %s between passes", async (_name, second) => {
      let pass = 0;
      const t = setup({ file: { chunks: () => (pass++ <= 1 ? [BYTES] : second()), statSize: BYTES.length }, handleSize: BYTES.length });
      const out = await t.handler(cmd(t.info.handleId));
      expect(out).toMatchObject({ ok: false, statusCode: 409, error: { code: "UPLOAD_FILE_CHANGED" } });
      expect(t.putFetch.mock.calls[0]![1].signal.aborted).toBe(true);
      expect(t.streams.closed).toBe(1);
      noLeak(out, t.logs);
    });
  });

  it("rejects an empty file before any network call", async () => {
    const t = setup({ file: { chunks: () => [] } });
    expect(await t.handler(cmd(t.info.handleId))).toMatchObject({
      ok: false,
      error: { code: "UPLOAD_REJECTED", details: { backendCode: "VALIDATION_FAILED" } },
    });
    expect(t.backendFetch).not.toHaveBeenCalled();
  });

  describe("upload URL rule", () => {
    it.each([
      "http://example.com/x",
      "http://localhost.evil.com/x",
      "ftp://storage.test/x",
      "https://user:pw@storage.test/x",
      "https://user@storage.test/x",
    ])("rejects %s without a PUT", async (uploadUrl) => {
      const t = setup({ intent: () => json(grantBody({ uploadUrl })) });
      const out = await t.handler(cmd(t.info.handleId));
      expect(out).toMatchObject({ ok: false, error: { code: "UPLOAD_REJECTED", details: { backendCode: "UPLOAD_URL_REJECTED" } } });
      expect(t.putFetch).not.toHaveBeenCalled();
      expect(JSON.stringify(out)).not.toContain("storage.test");
    });

    it.each(["http://127.0.0.1:9000/blob?sig=1", "http://localhost:9000/blob", "https://storage.test/blob"])(
      "accepts %s",
      async (uploadUrl) => {
        const t = setup({ intent: () => json(grantBody({ uploadUrl })) });
        expect(await t.handler(cmd(t.info.handleId))).toMatchObject({ ok: true });
        expect(t.putFetch.mock.calls[0]![0]).toBe(uploadUrl);
      },
    );

    it("rejects a file larger than maxSizeBytes before the PUT", async () => {
      const t = setup({ intent: () => json(grantBody({ maxSizeBytes: 3 })) });
      expect(await t.handler(cmd(t.info.handleId))).toMatchObject({ ok: false, error: { code: "UPLOAD_REJECTED" } });
      expect(t.putFetch).not.toHaveBeenCalled();
    });

    it("does not follow a redirect (fetch errors, reported as transport failure)", async () => {
      const t = setup({
        put: async () => {
          throw new TypeError("redirect mode is set to error: https://storage.test/secret-sig?X-Amz-Signature=SENTINEL");
        },
      });
      const out = await t.handler(cmd(t.info.handleId));
      expect(out).toMatchObject({ ok: false, error: { code: "UPLOAD_TRANSPORT_FAILED", retryable: true } });
      noLeak(out, t.logs);
    });
  });

  describe("error mapping", () => {
    it.each([
      [403, "FORBIDDEN"],
      [422, "VALIDATION_FAILED"],
    ])("maps backend %i to UPLOAD_REJECTED with the backend code", async (status, code) => {
      const t = setup({ intent: () => json({ code, message: "x" }, status) });
      expect(await t.handler(cmd(t.info.handleId))).toMatchObject({
        ok: false,
        statusCode: status,
        error: { code: "UPLOAD_REJECTED", details: { backendCode: code } },
      });
      expect(t.putFetch).not.toHaveBeenCalled();
    });

    it("maps 5xx and a network error on the intent call to retryable transport failures", async () => {
      for (const intent of [() => json({}, 500), (): Response => { throw new TypeError("connect ECONNREFUSED"); }]) {
        const t = setup({ intent });
        expect(await t.handler(cmd(t.info.handleId))).toMatchObject({
          ok: false,
          statusCode: 502,
          error: { code: "UPLOAD_TRANSPORT_FAILED", retryable: true },
        });
      }
    });

    it("maps an invalid grant to a transport failure", async () => {
      const t = setup({ intent: () => json({ uploadId: "x" }) });
      expect(await t.handler(cmd(t.info.handleId))).toMatchObject({ ok: false, error: { code: "UPLOAD_TRANSPORT_FAILED" } });
    });

    it("maps a PUT 4xx to STORAGE_REJECTED and a PUT 5xx to transport", async () => {
      const respond = (status: number) => async (_u: string, init: UploadPutInit) => {
        const reader = init.body.getReader();
        while (!(await reader.read()).done);
        return new Response(null, { status });
      };
      const four = setup({ put: respond(403) });
      expect(await four.handler(cmd(four.info.handleId))).toMatchObject({
        ok: false,
        statusCode: 403,
        error: { code: "UPLOAD_REJECTED", details: { backendCode: "STORAGE_REJECTED" } },
      });
      const five = setup({ put: respond(503) });
      expect(await five.handler(cmd(five.info.handleId))).toMatchObject({ ok: false, error: { code: "UPLOAD_TRANSPORT_FAILED", retryable: true } });
    });

    it("is CAPABILITY_NOT_ENABLED without a bearer", async () => {
      const t = setup({ token: undefined });
      expect(await t.handler(cmd(t.info.handleId))).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
    });
  });

  describe("cancellation", () => {
    const hangingPut = (started: () => void) => async (_u: string, init: UploadPutInit) => {
      started();
      await new Promise<never>((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted https://storage.test/secret-sig")), { once: true });
      });
      throw new Error("unreachable");
    };

    it.each([
      ["session end", (t: ReturnType<typeof setup>) => t.abort("s1")],
      ["sign-out", (t: ReturnType<typeof setup>) => t.abort()],
    ])("aborts the PUT and closes streams on %s", async (_n, trigger) => {
      let started = false;
      const t = setup({ put: hangingPut(() => (started = true)) });
      const pending = t.handler(cmd(t.info.handleId));
      await vi.waitFor(() => expect(started).toBe(true));
      trigger(t);
      const out = await pending;
      expect(out).toMatchObject({ ok: false, error: { code: "UPLOAD_TRANSPORT_FAILED" } });
      expect(t.putFetch.mock.calls[0]![1].signal.aborted).toBe(true);
      expect(t.streams.closed).toBe(1);
      noLeak(out, t.logs);
    });

    it("stops the hash pass on sign-out without calling the backend", async () => {
      const t = setup();
      let read = 0;
      let closed = false;
      const backendFetch = vi.fn(async () => json(grantBody()));
      let abort!: (id?: string) => void;
      const handler = createAssetsUploadHandler({
        registry: t.registry,
        fs: {
          open: async () => ({
            fstat: async () => ({ size: BYTES.length * 4 }),
            read: () => ({
              destroy() {},
              async *[Symbol.asyncIterator]() {
                for (let i = 0; i < 4; i++) {
                  read++;
                  if (i === 1) abort();
                  yield BYTES;
                }
              },
            }),
            close: async () => {
              closed = true;
            },
          }),
        },
        backend: { baseUrl: "https://api.example", getAccessToken: () => TOKEN, fetch: backendFetch as never },
        fetch: t.putFetch,
        subscribeAbort: (a) => ((abort = a), () => undefined),
      });
      const big = t.registry.register({
        absolutePath: PATH,
        filename: "plan.pdf",
        mimeType: "application/pdf",
        sizeBytes: BYTES.length * 4,
        rendererSessionId: "s1",
      });
      expect(await handler(cmd(big.handleId))).toMatchObject({ ok: false, error: { code: "UPLOAD_TRANSPORT_FAILED" } });
      expect(read).toBe(2);
      expect(closed).toBe(true);
      expect(backendFetch).not.toHaveBeenCalled();
    });

    it("ignores abort of another session", async () => {
      let started = false;
      const t = setup({ put: hangingPut(() => (started = true)) });
      void t.handler(cmd(t.info.handleId));
      await vi.waitFor(() => expect(started).toBe(true));
      t.abort("other");
      expect(t.putFetch.mock.calls[0]![1].signal.aborted).toBe(false);
      t.abort();
    });

    it("aborts when the long-call deadline fires", async () => {
      let fire!: () => void;
      let started = false;
      const t = setup({ put: hangingPut(() => (started = true)) });
      const handler = createAssetsUploadHandler({
        registry: t.registry,
        fs: { open: async () => ({ fstat: async () => ({ size: BYTES.length }), read: () => ({ destroy() {}, async *[Symbol.asyncIterator]() { yield BYTES; } }), close: async () => undefined }) },
        backend: { baseUrl: "https://api.example", getAccessToken: () => TOKEN, fetch: (async () => json(grantBody())) as never },
        fetch: t.putFetch,
        clock: { setTimeout: (fn) => ((fire = fn), 1), clearTimeout: () => undefined },
      });
      const pending = handler(cmd(t.info.handleId));
      await vi.waitFor(() => expect(started).toBe(true));
      fire();
      expect(await pending).toMatchObject({ ok: false, error: { code: "UPLOAD_TRANSPORT_FAILED", retryable: true } });
    });
  });

  it("never holds more than one chunk of a 64 MiB file", async () => {
    const CHUNK = 64 * 1024;
    const TOTAL = 64 * 1024 * 1024;
    let largest = 0;
    const chunk = new Uint8Array(CHUNK).fill(7);
    const t = setup({
      file: {
        chunks: () => {
          // Lazy: a real array of 1024 references to one buffer.
          largest = Math.max(largest, chunk.byteLength);
          return Array.from({ length: TOTAL / CHUNK }, () => chunk);
        },
      },
      intent: () => json(grantBody({ maxSizeBytes: TOTAL })),
      put: async (_u, init) => {
        const reader = init.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          largest = Math.max(largest, value.byteLength);
        }
        return new Response(null, { status: 200 });
      },
    });
    const out = await t.handler(cmd(t.info.handleId));
    expect(out).toMatchObject({ ok: true, result: { sizeBytes: TOTAL } });
    expect(largest).toBeLessThanOrEqual(CHUNK);
  });
});

import { describe, expect, it, vi } from "vitest";
import type { BridgeCommand, DeadlineClock } from "@mach-bim/bridge-core";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { createBackendForwarder } from "./backend-forwarder.js";
import type { BackendFetch } from "./backend-forwarder.js";

const TOKEN = "secret-token-123";
const UUID = "11111111-1111-4111-8111-111111111111";

const cmd = (method: string, payload: Record<string, unknown> = {}, timeoutMs = 1000): BridgeCommand => ({
  bridgeVersion: 1,
  requestId: UUID,
  rendererSessionId: UUID,
  method: method as BridgeMethod,
  timeoutMs,
  payload,
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const make = (fetch: BackendFetch, extra: { token?: string | undefined; clock?: DeadlineClock } = {}) =>
  createBackendForwarder({
    baseUrl: "https://api.example",
    getAccessToken: () => ("token" in extra ? extra.token : TOKEN),
    fetch,
    ...(extra.clock ? { clock: extra.clock } : {}),
  });

const emptyList = { items: [], nextCursor: null };
const job = () => ({
  jobId: "00000000-0000-4000-8000-000000000013",
  state: "QUEUED",
  progress: 0,
  correlationId: "00000000-0000-4000-8000-000000000010",
});

describe("createBackendForwarder", () => {
  it("sends listProjects with bearer and returns the body", async () => {
    const fetch = vi.fn<BackendFetch>(async () => json(emptyList));
    const out = await make(fetch)(cmd("shared.listProjects", { query: { limit: 5 } }));
    expect(out).toMatchObject({ ok: true, statusCode: 200, result: emptyList });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.example/v2/projects?limit=5");
    expect(init.method).toBe("GET");
    expect(init.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(init.redirect).toBe("error");
  });

  it("copies only ETag byte for byte", async () => {
    const out = await make(async () =>
      json(emptyList, 200, { ETag: '"v7"', "Set-Cookie": "a=b", Authorization: "x" }),
    )(cmd("shared.listProjects"));
    expect(out).toMatchObject({ ok: true, etag: '"v7"' });
    const s = JSON.stringify(out);
    expect(s).not.toContain("a=b");
    expect(s).not.toContain("Set-Cookie");
  });

  it("omits etag when absent", async () => {
    const out = await make(async () => json(emptyList))(cmd("shared.listProjects"));
    expect(out).not.toHaveProperty("etag");
  });

  it("passes a valid server error through unchanged", async () => {
    const err = {
      code: "CONFLICT",
      message: "stale",
      correlationId: "00000000-0000-4000-8000-000000000010",
      retryable: false,
      fieldErrors: [{ path: "/a", code: "x", message: "m" }],
    };
    const out = await make(async () => json(err, 409))(cmd("shared.listProjects"));
    expect(out).toEqual({ ok: false, statusCode: 409, error: err });
  });

  it.each([
    ["wrong success status", () => json(emptyList, 200), "shared.createProject"],
    ["non-JSON", () => new Response("<html>", { status: 200 }), "shared.listProjects"],
    ["invalid UTF-8", () => new Response(new Uint8Array([0x7b, 0xff, 0x7d]), { status: 200 }), "shared.listProjects"],
    ["schema-invalid", () => json({ nope: 1 }), "shared.listProjects"],
    ["3xx", () => new Response("{}", { status: 302 }), "shared.listProjects"],
    ["invalid error body", () => json({ nope: 1 }, 500), "shared.listProjects"],
  ])("maps %s to INTERNAL", async (_n, res, method) => {
    const payload = method === "shared.createProject" ? { body: { name: "x" } } : {};
    const out = await make(async () => res())(cmd(method, payload));
    expect(out).toMatchObject({ ok: false, error: { code: "INTERNAL", retryable: false } });
  });

  it("returns 202 for cancelJob", async () => {
    const out = await make(async () => json(job(), 202))(
      cmd("shared.cancelJob", { path: { projectId: "p", jobId: "j" } }),
    );
    expect(out).toMatchObject({ ok: true, statusCode: 202, result: job() });
  });

  it("never leaks the token when fetch rejects", async () => {
    const out = await make(async () => {
      throw new Error(`failed https://api.example Authorization: Bearer ${TOKEN}`);
    })(cmd("shared.listProjects"));
    expect(out).toMatchObject({ ok: false, error: { code: "INTERNAL", retryable: true } });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it("does not call fetch without a token", async () => {
    const fetch = vi.fn<BackendFetch>();
    const out = await make(fetch, { token: undefined })(cmd("shared.listProjects"));
    expect(fetch).not.toHaveBeenCalled();
    expect(out).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
  });

  it("returns DEADLINE_EXCEEDED at the deadline and ignores a late response", async () => {
    let fire: () => void = () => undefined;
    const clock: DeadlineClock = {
      setTimeout: (fn) => {
        fire = fn;
        return 1;
      },
      clearTimeout: () => undefined,
    };
    let resolveFetch: (r: Response) => void = () => undefined;
    const fetch: BackendFetch = (_u, init) =>
      new Promise((resolve) => {
        resolveFetch = resolve;
        expect(init.signal.aborted).toBe(false);
      });
    const pending = make(fetch, { clock })(cmd("shared.listProjects"));
    await Promise.resolve();
    fire();
    resolveFetch(json(emptyList));
    expect(await pending).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED", retryable: true } });
  });

  it("returns IPC_LIMIT_EXCEEDED from a declared Content-Length without reading the body", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1));
      },
    });
    const response = new Response(stream, { status: 200, headers: { "content-length": String(2 * 1024 * 1024) } });
    const out = await make(async () => response)(cmd("shared.listProjects"));
    expect(out).toMatchObject({ ok: false, error: { code: "IPC_LIMIT_EXCEEDED" } });
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it("returns IPC_LIMIT_EXCEEDED for a 2 MiB body without reading it all", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(256 * 1024).fill(32);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= 8) return c.close();
        pulled++;
        c.enqueue(chunk);
      },
    });
    const out = await make(async () => new Response(stream, { status: 200 }))(cmd("shared.listProjects"));
    expect(out).toMatchObject({ ok: false, error: { code: "IPC_LIMIT_EXCEEDED" } });
    expect(pulled).toBeLessThan(8);
  });
});

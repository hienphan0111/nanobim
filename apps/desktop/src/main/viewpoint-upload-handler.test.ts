import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { BridgeCommand } from "@mach-bim/bridge-core";
import type { LocalAgentChannel, LocalRequestOutcome } from "./agent-link.js";
import { createViewpointUploadHandler } from "./viewpoint-upload-handler.js";
import type { ViewpointPutInit } from "./viewpoint-upload-handler.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const VIEWPOINT = "33333333-3333-4333-8333-333333333333";
const UPLOAD = "22222222-2222-4222-8222-222222222222";
const URL_TOKEN = "https://storage.test/put?X-Amz-Signature=SENTINEL-uniq-7f3a";
const BYTES = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 251));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const cmd = (payload: Record<string, unknown> = { projectId: PROJECT, viewpointId: VIEWPOINT }, timeoutMs = 10_000): BridgeCommand => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: "r",
  rendererSessionId: "s1",
  method: "assets.uploadViewpointImage",
  timeoutMs,
  payload,
});

const chunksOf = (bytes: Buffer, size: number, over: { sha256?: string; byteLength?: number } = {}) => {
  const out: LocalRequestOutcome[] = [];
  for (let o = 0; o < bytes.length; o += size) {
    const end = Math.min(o + size, bytes.length);
    out.push({
      kind: "OK",
      result: {
        viewpointId: VIEWPOINT,
        sha256: over.sha256 ?? sha(bytes),
        byteLength: over.byteLength ?? bytes.length,
        offset: o,
        dataBase64: bytes.subarray(o, end).toString("base64"),
        nextOffset: end === bytes.length ? null : end,
      },
    });
  }
  return out;
};

const grant = (over: Record<string, unknown> = {}) => ({
  uploadId: UPLOAD,
  uploadUrl: URL_TOKEN,
  method: "PUT",
  expiresAt: "2026-10-23T01:00:00Z",
  requiredHeaders: { "Content-Type": "image/png" },
  maxSizeBytes: 20 * 1024 * 1024,
  ...over,
});

function setup(
  opts: {
    agent?: (offset: number) => Promise<LocalRequestOutcome> | LocalRequestOutcome;
    intent?: () => Response | Promise<Response>;
    put?: (url: string, init: ViewpointPutInit) => Promise<Response>;
    state?: "READY" | "OFFLINE";
  } = {},
) {
  const chunks = chunksOf(BYTES, 128);
  const requests: { method: string; payload: Record<string, unknown> }[] = [];
  const channel: LocalAgentChannel = {
    request: async (method, payload) => {
      const p = payload as Record<string, unknown>;
      requests.push({ method, payload: p });
      const offset = p["offset"] as number;
      return opts.agent ? opts.agent(offset) : chunks[Math.floor(offset / 128)]!;
    },
  };
  const backendFetch = vi.fn(async (_u: string, _i: unknown) => (opts.intent ? opts.intent() : new Response(JSON.stringify(grant()), { status: 201 })));
  const putFetch = vi.fn<(url: string, init: ViewpointPutInit) => Promise<Response>>(opts.put ?? (async () => new Response(null, { status: 200 })));
  const logs: string[] = [];
  let abort: ((id?: string) => void) | undefined;
  const handler = createViewpointUploadHandler({
    agentState: () => opts.state ?? "READY",
    channel: () => channel,
    backend: { baseUrl: "https://api.example", getAccessToken: () => "tok", fetch: backendFetch as never },
    fetch: putFetch,
    newKey: () => "00000000-0000-4000-8000-000000000001",
    log: (l) => logs.push(l),
    subscribeAbort: (a) => {
      abort = a;
      return () => undefined;
    },
  });
  return { handler, backendFetch, putFetch, logs, requests, abort: () => abort?.() };
}

const noLeak = (value: unknown, logs: string[]) => {
  const text = JSON.stringify(value) + logs.join("\n");
  for (const s of ["SENTINEL", "storage.test", "X-Amz"]) expect(text).not.toContain(s);
};

describe("assets.uploadViewpointImage", () => {
  it("PUTs the concatenated chunks and creates the intent from the agent metadata", async () => {
    const t = setup();
    const out = await t.handler(cmd());
    expect(out).toEqual({ ok: true, statusCode: 200, result: { uploadId: UPLOAD, sha256: sha(BYTES), sizeBytes: BYTES.length } });
    const body = JSON.parse((t.backendFetch.mock.calls[0]![1] as { body: string }).body);
    expect(body).toEqual({ fileName: `viewpoint-${VIEWPOINT}.png`, mimeType: "image/png", sizeBytes: BYTES.length, sha256: sha(BYTES), purpose: "ISSUE_EVIDENCE" });
    const [url, init] = t.putFetch.mock.calls[0]!;
    expect(url).toBe(URL_TOKEN);
    expect(Buffer.from(await init.body.arrayBuffer()).equals(BYTES)).toBe(true);
    expect(Object.keys(init.headers).map((h) => h.toLowerCase())).not.toContain("authorization");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    noLeak(out, t.logs);
  });

  it("refuses a malformed payload", async () => {
    for (const payload of [{ projectId: "x", viewpointId: VIEWPOINT }, { projectId: PROJECT }, { projectId: PROJECT, viewpointId: VIEWPOINT, extra: 1 }]) {
      const t = setup();
      expect(await t.handler(cmd(payload))).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
      expect(t.requests).toHaveLength(0);
    }
  });

  it("answers INVALID with no intent and no PUT for a tampered byte", async () => {
    const tampered = Buffer.from(BYTES);
    tampered.writeUInt8(tampered.readUInt8(200) ^ 1, 200);
    const bad = chunksOf(tampered, 128, { sha256: sha(BYTES) });
    const t = setup({ agent: (o) => bad[Math.floor(o / 128)]! });
    const out = await t.handler(cmd());
    expect(out).toMatchObject({ ok: false, error: { code: "INVALID" } });
    expect(t.backendFetch).not.toHaveBeenCalled();
    expect(t.putFetch).not.toHaveBeenCalled();
    noLeak(out, t.logs);
  });

  it("answers INVALID before any intent for a declared length above 8 MiB", async () => {
    const big = chunksOf(BYTES, 128, { byteLength: 8 * 1024 * 1024 + 1 });
    const t = setup({ agent: (o) => big[Math.floor(o / 128)]! });
    const out = await t.handler(cmd());
    expect(out).toMatchObject({ ok: false, error: { code: "INVALID" } });
    expect(t.backendFetch).not.toHaveBeenCalled();
    noLeak(out, t.logs);
  });

  it("maps an agent NOT_FOUND to NOT_FOUND", async () => {
    const t = setup({ agent: () => ({ kind: "AGENT_ERROR", code: "NOT_FOUND" }) });
    const out = await t.handler(cmd());
    expect(out).toMatchObject({ ok: false, statusCode: 404, error: { code: "NOT_FOUND" } });
    expect(t.backendFetch).not.toHaveBeenCalled();
    noLeak(out, t.logs);
  });

  it("answers AGENT_UNAVAILABLE when the agent is not ready", async () => {
    const t = setup({ state: "OFFLINE" });
    expect(await t.handler(cmd())).toMatchObject({ ok: false, error: { code: "AGENT_UNAVAILABLE" } });
  });

  it("forwards a backend intent rejection without leaking", async () => {
    const t = setup({ intent: () => new Response(JSON.stringify({ code: "QUOTA_EXCEEDED" }), { status: 409 }) });
    const out = await t.handler(cmd());
    expect(out).toMatchObject({ ok: false, statusCode: 409, error: { code: "UPLOAD_REJECTED", details: { backendCode: "QUOTA_EXCEEDED" } } });
    expect(t.putFetch).not.toHaveBeenCalled();
    noLeak(out, t.logs);
  });

  it("maps a non-2xx PUT like assets.upload", async () => {
    const t4 = setup({ put: async () => new Response(null, { status: 403 }) });
    const o4 = await t4.handler(cmd());
    expect(o4).toMatchObject({ ok: false, statusCode: 403, error: { code: "UPLOAD_REJECTED", details: { backendCode: "STORAGE_REJECTED" } } });
    noLeak(o4, t4.logs);
    const t5 = setup({ put: async () => new Response(null, { status: 503 }) });
    const o5 = await t5.handler(cmd());
    expect(o5).toMatchObject({ ok: false, error: { code: "UPLOAD_TRANSPORT_FAILED" } });
    noLeak(o5, t5.logs);
  });

  it("does not leak the URL when the PUT throws", async () => {
    const t = setup({ put: async (url) => Promise.reject(new Error(`failed ${url}`)) });
    const out = await t.handler(cmd());
    expect(out).toMatchObject({ ok: false, error: { code: "UPLOAD_TRANSPORT_FAILED" } });
    noLeak(out, t.logs);
  });

  it("aborts the PUT at the deadline and answers DEADLINE_EXCEEDED", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const t = setup({
        put: (_u, init) => {
          signal = init.signal;
          return new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(new Error(URL_TOKEN))));
        },
      });
      const pending = t.handler(cmd(undefined, 5000));
      await vi.advanceTimersByTimeAsync(3001);
      const out = await pending;
      expect(signal?.aborted).toBe(true);
      expect(out).toMatchObject({ ok: false, statusCode: 504, error: { code: "DEADLINE_EXCEEDED" } });
      noLeak(out, t.logs);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops late agent chunks after the deadline", async () => {
    vi.useFakeTimers();
    try {
      let release: (() => void) | undefined;
      const t = setup({
        agent: (o) => new Promise((resolve) => (release = () => resolve(chunksOf(BYTES, 128)[o / 128]!))),
      });
      const pending = t.handler(cmd(undefined, 5000));
      await vi.advanceTimersByTimeAsync(3001);
      expect(await pending).toMatchObject({ ok: false, error: { code: "DEADLINE_EXCEEDED" } });
      release?.();
      await vi.advanceTimersByTimeAsync(10);
      expect(t.backendFetch).not.toHaveBeenCalled();
      expect(t.requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

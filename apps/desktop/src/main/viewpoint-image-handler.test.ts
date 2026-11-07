import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { BridgeCommand, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { VIEWPOINT_IMAGE_HEADERS, routeAppRequest } from "./app-protocol.js";
import { ViewpointImageAssets } from "./viewpoint-image-assets.js";
import { createViewpointImageHandler } from "./viewpoint-image-handler.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const VIEWPOINT = "22222222-2222-4222-8222-222222222222";
const REVISION = "33333333-3333-4333-8333-333333333333";
const SIGNED = "https://files.example.com/blob?sig=URL-SENTINEL";
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG = Uint8Array.from([...PNG_HEAD, 1, 2, 3, 4, 5, 6, 7, 8]);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const cmd = (): BridgeCommand => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: "r",
  rendererSessionId: "s1",
  method: "assets.getViewpointImage",
  timeoutMs: 10_000,
  payload: { projectId: PROJECT, viewpointId: VIEWPOINT },
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const apiError = (code: string, status: number) =>
  json({ code, message: "m", correlationId: "00000000-0000-4000-8000-000000000001", retryable: false }, status);
const viewpoint = (bytes: Uint8Array = PNG) => ({
  id: VIEWPOINT,
  imageRevisionId: REVISION,
  imageSha256: sha(bytes),
  capturedAt: "2026-10-14T10:00:00Z",
  sourceKind: "MANUAL_UPLOAD",
});
const grant = { sourceRevisionId: REVISION, downloadUrl: SIGNED, expiresAt: "2099-01-01T00:00:00Z", sha256: "a".repeat(64) };

function setup(opts: { vp?: () => Response; grant?: () => Response; download?: () => Response; maxBytes?: number; token?: string | undefined } = {}) {
  const images = new ViewpointImageAssets();
  const register = vi.spyOn(images, "register");
  const logs: string[] = [];
  const backend = vi.fn(async (url: string) =>
    url.includes("/viewpoints/") ? (opts.vp?.() ?? json(viewpoint())) : (opts.grant?.() ?? json(grant)),
  );
  const download = vi.fn(async (_url: string, _init: unknown) => opts.download?.() ?? new Response(PNG));
  const handler = createViewpointImageHandler({
    backend: { baseUrl: "https://api.example", getAccessToken: () => ("token" in opts ? opts.token : "user-token"), fetch: backend as never },
    fetch: download as never,
    images,
    log: (l) => logs.push(l),
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
  });
  return { handler, images, register, backend, download, logs };
}

const errorOf = (o: HandlerOutcome) => {
  if (o.ok) throw new Error("expected failure");
  return o;
};

describe("assets.getViewpointImage handler", () => {
  it("happy path: registers the bytes and serves them through app-protocol", async () => {
    const t = setup();
    const out = await t.handler(cmd());
    if (!out.ok) throw new Error(JSON.stringify(out));
    const result = out.result as { imageUrl: string; sha256: string; byteLength: number; viewpointId: string };
    expect(validate("viewpoint-image", result).ok).toBe(true);
    expect(result).toMatchObject({ viewpointId: VIEWPOINT, sha256: sha(PNG), byteLength: PNG.length });
    const route = routeAppRequest("/root", result.imageUrl, t.images);
    expect(route).toMatchObject({ kind: "image", headers: VIEWPOINT_IMAGE_HEADERS });
    if (route.kind !== "image") throw new Error("no image");
    expect(Buffer.from(route.bytes).equals(Buffer.from(PNG))).toBe(true);
  });

  it("calls the backend with the bearer and redirect:error, and the presigned GET without Authorization", async () => {
    const t = setup();
    await t.handler(cmd());
    expect(t.backend).toHaveBeenCalledTimes(2);
    const [url1, init1] = t.backend.mock.calls[0] as unknown as [string, { headers: Record<string, string>; redirect: string }];
    expect(url1).toBe(`https://api.example/v2/projects/${PROJECT}/viewpoints/${VIEWPOINT}`);
    expect(init1.headers["Authorization"]).toBe("Bearer user-token");
    expect(init1.redirect).toBe("error");
    const [url2] = t.backend.mock.calls[1] as unknown as [string];
    expect(url2).toBe(`https://api.example/v2/projects/${PROJECT}/source-revisions/${REVISION}/download`);
    const [dUrl, dInit] = t.download.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    expect(dUrl).toBe(SIGNED);
    expect(dInit).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
    expect(JSON.stringify(dInit)).not.toContain("Authorization");
    expect(dInit).not.toHaveProperty("headers");
  });

  it("rejects a flipped byte (hash mismatch) and registers nothing", async () => {
    const flipped = Uint8Array.from(PNG);
    flipped[12] = (flipped[12] ?? 0) ^ 0xff;
    const t = setup({ download: () => new Response(flipped) });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("INVALID");
    expect(t.register).not.toHaveBeenCalled();
  });

  it.each([
    ["JPEG", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6])],
    ["text", new TextEncoder().encode("hello world, not a png")],
  ])("rejects a %s body (signature mismatch) even when the hash matches", async (_n, body) => {
    const t = setup({ vp: () => json(viewpoint(body)), download: () => new Response(body) });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("INVALID");
    expect(t.register).not.toHaveBeenCalled();
  });

  it("aborts at the first byte over the 20 MiB cap and registers nothing", async () => {
    const cap = 20 * 1024 * 1024;
    const big = new Uint8Array(cap + 1);
    big.set(PNG_HEAD);
    const t = setup({ vp: () => json(viewpoint(big)), download: () => new Response(big) });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("INVALID");
    expect(t.register).not.toHaveBeenCalled();
    // An endless body is cancelled once the cap is crossed.
    const cancel = vi.fn();
    const endless = new Response(
      new ReadableStream<Uint8Array>({
        pull: (c) => c.enqueue(new Uint8Array(1024 * 1024)),
        cancel,
      }),
    );
    const t2 = setup({ download: () => endless });
    expect(errorOf(await t2.handler(cmd())).error.code).toBe("INVALID");
    expect(cancel).toHaveBeenCalled();
  });

  it("returns an 8 MiB image but refuses a larger one the viewpoint-image.json byteLength cannot express", async () => {
    const limit = 8 * 1024 * 1024;
    const largest = new Uint8Array(limit);
    largest.set(PNG_HEAD);
    const ok = setup({ vp: () => json(viewpoint(largest)), download: () => new Response(largest) });
    const out = await ok.handler(cmd());
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(validate("viewpoint-image", out.result).ok).toBe(true);
    const over = new Uint8Array(limit + 1);
    over.set(PNG_HEAD);
    const t = setup({ vp: () => json(viewpoint(over)), download: () => new Response(over) });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("INVALID");
    expect(t.register).not.toHaveBeenCalled();
  });

  it("passes SOURCE_NOT_READY through with its status", async () => {
    const t = setup({ grant: () => apiError("SOURCE_NOT_READY", 409) });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 409, error: { code: "SOURCE_NOT_READY" } });
    expect(t.download).not.toHaveBeenCalled();
    expect(t.register).not.toHaveBeenCalled();
  });

  it("maps a 404 viewpoint to NOT_FOUND", async () => {
    const t = setup({ vp: () => apiError("SOMETHING", 404) });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 404, error: { code: "NOT_FOUND" } });
    expect(t.backend).toHaveBeenCalledTimes(1);
  });

  it("is refused without a session", async () => {
    const t = setup({ token: undefined });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    expect(t.backend).not.toHaveBeenCalled();
  });

  it("answers DEADLINE_EXCEEDED when the download stalls past the deadline", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      t.download.mockImplementation(
        (_u: string, init: unknown) =>
          new Promise((_r, rej) => (init as { signal: AbortSignal }).signal.addEventListener("abort", () => rej(new Error("aborted")))),
      );
      const pending = t.handler({ ...cmd(), timeoutMs: 5000 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(errorOf(await pending)).toMatchObject({ statusCode: 504, error: { code: "DEADLINE_EXCEEDED" } });
      expect(t.register).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never leaks the presigned URL in results, errors or logs", async () => {
    const outcomes: HandlerOutcome[] = [];
    const logs: string[] = [];
    for (const opts of [
      {},
      { download: () => new Response("nope", { status: 500 }) },
      { download: () => { throw new Error(`boom ${SIGNED}`); } },
      { download: () => new Response(new Uint8Array(4)) },
    ]) {
      const t = setup(opts);
      outcomes.push(await t.handler(cmd()));
      logs.push(...t.logs);
    }
    expect(JSON.stringify(outcomes) + logs.join("\n")).not.toContain("URL-SENTINEL");
  });
});

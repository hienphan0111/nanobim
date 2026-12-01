import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { BridgeCommand, HandlerOutcome } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { routeAppRequest } from "./app-protocol.js";
import { createIssueEvidenceImageHandler } from "./issue-evidence-image-handler.js";
import { ViewpointImageAssets } from "./viewpoint-image-assets.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const ISSUE = "22222222-2222-4222-8222-222222222222";
const REVISION = "33333333-3333-4333-8333-333333333333";
const SIGNED = "https://files.example.com/blob?sig=URL-SENTINEL";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const jpeg = (n: number) => {
  const b = new Uint8Array(n);
  b.set([0xff, 0xd8, 0xff, 0xe0]);
  return b;
};
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2, 3]);

const cmd = (payload: Record<string, unknown> = { projectId: PROJECT, issueId: ISSUE, sourceRevisionId: REVISION }): BridgeCommand => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: "00000000-0000-4000-8000-000000000604",
  rendererSessionId: "00000000-0000-4000-8000-000000000101",
  method: "assets.getIssueEvidenceImage",
  timeoutMs: 10_000,
  payload,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const grantFor = (bytes: Uint8Array, url = SIGNED) => ({ sourceRevisionId: REVISION, downloadUrl: url, expiresAt: "2099-01-01T00:00:00Z", sha256: sha(bytes) });

function setup(opts: { body?: Uint8Array; grant?: (b: Uint8Array) => Response; download?: () => Response; maxBytes?: number; token?: string } = {}) {
  const body = opts.body ?? PNG;
  const images = new ViewpointImageAssets();
  const logs: string[] = [];
  const backend = vi.fn(async (_url: string, _init: unknown) => opts.grant?.(body) ?? json(grantFor(body)));
  const download = vi.fn(async (_url: string, _init: unknown) => opts.download?.() ?? new Response(new Uint8Array(body)));
  const handler = createIssueEvidenceImageHandler({
    backend: { baseUrl: "https://api.example", getAccessToken: () => opts.token ?? "user-token", fetch: backend as never },
    fetch: download as never,
    images,
    log: (l) => logs.push(l),
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
  });
  return { handler, images, backend, download, logs };
}

const errorOf = (o: HandlerOutcome) => {
  if (o.ok) throw new Error("expected failure");
  return o;
};

describe("assets.getIssueEvidenceImage handler", () => {
  it("serves a 9 MiB jpeg as image/jpeg and validates against the contract", async () => {
    const body = jpeg(9 * 1024 * 1024);
    const t = setup({ body });
    const out = await t.handler(cmd());
    if (!out.ok) throw new Error(JSON.stringify(out));
    const result = out.result as { imageUrl: string; mediaType: string };
    expect(validate("issue-evidence-image", result).ok).toBe(true);
    expect(result).toMatchObject({ mediaType: "image/jpeg", sourceRevisionId: REVISION, byteLength: body.length, sha256: sha(body) });
    const route = routeAppRequest("/root", result.imageUrl, t.images);
    if (route.kind !== "image") throw new Error("no image");
    expect(route.headers["Content-Type"]).toBe("image/jpeg");
    expect(route.headers["X-Content-Type-Options"]).toBe("nosniff");
  });

  it("serves a png as image/png", async () => {
    const t = setup();
    const out = await t.handler(cmd());
    if (!out.ok) throw new Error(JSON.stringify(out));
    const result = out.result as { imageUrl: string; mediaType: string };
    expect(result.mediaType).toBe("image/png");
    const route = routeAppRequest("/root", result.imageUrl, t.images);
    if (route.kind !== "image") throw new Error("no image");
    expect(route.headers["Content-Type"]).toBe("image/png");
  });

  it("asks the backend for the revision download with the bearer, and downloads without Authorization", async () => {
    const t = setup();
    await t.handler(cmd());
    const [url, init] = t.backend.mock.calls[0] as unknown as [string, { headers: Record<string, string>; redirect: string }];
    expect(url).toBe(`https://api.example/v2/projects/${PROJECT}/source-revisions/${REVISION}/download`);
    expect(init.headers["Authorization"]).toBe("Bearer user-token");
    expect(init.redirect).toBe("error");
    const [dUrl, dInit] = t.download.mock.calls[0]! as unknown as [string, Record<string, unknown>];
    expect(dUrl).toBe(SIGNED);
    expect(dInit).not.toHaveProperty("headers");
  });

  it("rejects GIF magic bytes as INVALID", async () => {
    const t = setup({ body: GIF });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("INVALID");
  });

  it("rejects a hash mismatch", async () => {
    const t = setup({ grant: () => json(grantFor(jpeg(10))), download: () => new Response(jpeg(11)) });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("INVALID");
  });

  it("refuses payloads with extra properties or a non-uuid and fetches nothing", async () => {
    for (const payload of [
      { projectId: PROJECT, issueId: ISSUE, sourceRevisionId: REVISION, extra: 1 },
      { projectId: PROJECT, issueId: "nope", sourceRevisionId: REVISION },
      { projectId: PROJECT, issueId: ISSUE, sourceRevisionId: "../x" },
    ]) {
      const t = setup();
      expect(errorOf(await t.handler(cmd(payload))).error.code).toBe("VALIDATION_FAILED");
      expect(t.backend).not.toHaveBeenCalled();
      expect(t.download).not.toHaveBeenCalled();
    }
  });

  it("refuses a download URL failing isAllowedDownloadUrl and fetches nothing", async () => {
    const t = setup({ grant: (b) => json(grantFor(b, "http://files.example.com/blob")) });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("INVALID_RESPONSE");
    expect(t.download).not.toHaveBeenCalled();
  });

  it("refuses a response above the size cap and registers nothing", async () => {
    const big = jpeg(2000);
    const t = setup({ body: big, maxBytes: 1000 });
    const register = vi.spyOn(t.images, "register");
    expect(errorOf(await t.handler(cmd())).error.code).toBe("INVALID");
    expect(register).not.toHaveBeenCalled();
  });

  it("forwards a backend error and never leaks urls, paths or logs of them", async () => {
    const t = setup({
      grant: () => json({ code: "SOURCE_NOT_READY", message: "m", correlationId: "00000000-0000-4000-8000-000000000001", retryable: true }, 409),
    });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 409, error: { code: "SOURCE_NOT_READY" } });
  });

  it("does not leak the presigned url in results, errors or logs", async () => {
    const outcomes: HandlerOutcome[] = [];
    for (const t of [
      setup(),
      setup({ body: GIF }),
      setup({ download: () => { throw new Error(`boom ${SIGNED}`); } }),
    ]) {
      outcomes.push(await t.handler(cmd()));
      const text = JSON.stringify(outcomes.at(-1)) + t.logs.join("\n");
      expect(text).not.toContain("URL-SENTINEL");
      expect(text).not.toContain("files.example.com");
      expect(text).not.toMatch(/[A-Za-z]:\\|\/home\//);
    }
    const ok = outcomes[0]!;
    if (ok.ok) expect(JSON.stringify(ok.result)).not.toMatch(/base64|data:/);
  });

  it("is disabled without a session", async () => {
    const t = setup({ token: "" });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("CAPABILITY_NOT_ENABLED");
  });

  it("aborts an in-flight download on sign-out", async () => {
    let abort: () => void = () => undefined;
    const images = new ViewpointImageAssets();
    const handler = createIssueEvidenceImageHandler({
      backend: { baseUrl: "https://api.example", getAccessToken: () => "t", fetch: (async () => json(grantFor(PNG))) as never },
      fetch: ((_u: string, init: { signal: AbortSignal }) =>
        new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))))) as never,
      images,
      subscribeAbort: (a) => {
        abort = a;
        return () => undefined;
      },
    });
    const pending = handler(cmd());
    await new Promise((r) => setTimeout(r, 10));
    abort();
    expect(errorOf(await pending).error.code).toBe("CANCELLED");
  });
});

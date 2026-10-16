import { describe, expect, it } from "vitest";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { buildBackendRequest, BackendRequestError } from "./backend-request.js";
import type { BackendRequestOptions } from "./backend-request.js";
import type { BridgeCommand } from "./envelope.js";

const cmd = (method: string, payload: Record<string, unknown> = {}): BridgeCommand => ({
  bridgeVersion: 1,
  requestId: "r1",
  rendererSessionId: "s1",
  method: method as BridgeMethod,
  timeoutMs: 1000,
  payload,
});
const opts: BackendRequestOptions = { baseUrl: "https://api.example", accessToken: "tok", idempotencyKey: "main-key" };
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof BackendRequestError ? e.code : "OTHER";
  }
  return "NONE";
};

describe("buildBackendRequest", () => {
  it("builds createIssue with bearer and main-derived idempotency key", () => {
    const r = buildBackendRequest(
      cmd("shared.createIssue", {
        path: { projectId: "p1" },
        header: { "Idempotency-Key": "renderer", Authorization: "Bearer evil", Cookie: "a=b", "If-Match": "etag" },
        body: { title: "t" },
      }),
      opts,
    );
    expect(r.method).toBe("POST");
    expect(r.url).toBe("https://api.example/v2/projects/p1/issues");
    expect(r.headers).toEqual({
      Authorization: "Bearer tok",
      "Idempotency-Key": "main-key",
      "If-Match": "etag",
      "Content-Type": "application/json",
    });
    expect(r.body).toBe('{"title":"t"}');
  });

  it("declares JSON bodies with a main-owned content type", async () => {
    const built = buildBackendRequest(
      cmd("shared.createIssue", {
        path: { projectId: "p" },
        header: { "content-type": "text/plain", "X-Untrusted": "renderer" },
        body: { title: "t" },
      }),
      opts,
    );
    const request = new Request(built.url, built);
    expect(request.headers.get("Content-Type")).toBe("application/json");
    expect(request.headers.has("X-Untrusted")).toBe(false);
    expect(await request.text()).toBe('{"title":"t"}');
  });

  it("omits the body and content type for requests without a body", () => {
    const built = buildBackendRequest(cmd("shared.listProjects"), opts);
    expect(built.body).toBeUndefined();
    expect(new Request(built.url, built).headers.has("Content-Type")).toBe(false);
  });

  it("never forwards a renderer idempotency key when main supplies none or method is a read", () => {
    const h = { "Idempotency-Key": "renderer" };
    const noKey = buildBackendRequest(cmd("shared.createIssue", { path: { projectId: "p" }, header: h }), {
      ...opts,
      idempotencyKey: undefined,
    });
    expect(noKey.headers["Idempotency-Key"]).toBeUndefined();
    const read = buildBackendRequest(cmd("shared.listIssues", { path: { projectId: "p" }, header: h }), opts);
    expect(read.headers["Idempotency-Key"]).toBeUndefined();
    expect(read.method).toBe("GET");
  });

  it("appends query skipping undefined and repeating arrays", () => {
    const r = buildBackendRequest(
      cmd("shared.listIssues", { path: { projectId: "p" }, query: { a: ["x", "y z"], b: undefined, c: 1 } }),
      opts,
    );
    expect(r.url).toBe("https://api.example/v2/projects/p/issues?a=x&a=y%20z&c=1");
  });

  it("does not double the /v2 prefix", () => {
    const r = buildBackendRequest(cmd("shared.listProjects"), { ...opts, baseUrl: "https://api.example/v2/" });
    expect(r.url).toBe("https://api.example/v2/projects");
  });

  it.each(["../x", "a/b", "", "..", "a\\b"])("rejects path param %j", (v) => {
    expect(codeOf(() => buildBackendRequest(cmd("shared.listIssues", { path: { projectId: v } }), opts))).toBe(
      "INVALID_PAYLOAD",
    );
  });

  it("rejects missing and extra path params", () => {
    expect(codeOf(() => buildBackendRequest(cmd("shared.listIssues", {}), opts))).toBe("INVALID_PAYLOAD");
    expect(
      codeOf(() => buildBackendRequest(cmd("shared.listIssues", { path: { projectId: "p", extra: "x" } }), opts)),
    ).toBe("INVALID_PAYLOAD");
  });

  it("rejects methods without a shared route", () => {
    for (const m of ["assets.export", "local.listModels", "shared.nope", "toString"]) {
      expect(codeOf(() => buildBackendRequest(cmd(m), opts))).toBe("METHOD_NOT_ALLOWED");
    }
  });

  it("requires https, allowing 127.0.0.1 only with the loopback flag", () => {
    const loop = { ...opts, baseUrl: "http://127.0.0.1:8080" };
    expect(codeOf(() => buildBackendRequest(cmd("shared.listProjects"), { ...opts, baseUrl: "http://api.example" }))).toBe(
      "INVALID_BASE_URL",
    );
    expect(codeOf(() => buildBackendRequest(cmd("shared.listProjects"), loop))).toBe("INVALID_BASE_URL");
    expect(buildBackendRequest(cmd("shared.listProjects"), { ...loop, allowInsecureLoopback: true }).url).toBe(
      "http://127.0.0.1:8080/v2/projects",
    );
    expect(
      codeOf(() =>
        buildBackendRequest(cmd("shared.listProjects"), { ...loop, baseUrl: "http://evil.com", allowInsecureLoopback: true }),
      ),
    ).toBe("INVALID_BASE_URL");
  });

  it("keeps the origin when a path param is an encoded host", () => {
    const r = buildBackendRequest(cmd("shared.listIssues", { path: { projectId: "%2F%2Fevil.com" } }), opts);
    expect(new URL(r.url).origin).toBe("https://api.example");
    expect(r.url).toBe("https://api.example/v2/projects/%252F%252Fevil.com/issues");
  });
});

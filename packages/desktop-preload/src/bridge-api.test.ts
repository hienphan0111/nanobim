import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeMethod, BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { BRIDGE_CHANNEL, createBridgeApi } from "./index.js";
import type { BridgeApi } from "./index.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const createIssuePayload: Parameters<BridgeApi["shared"]["createIssue"]>[0] = {
  path: { projectId: "p1" },
  body: {
    title: "Synthetic issue",
    description: "Synthetic description",
    severity: "LOW",
    assigneeId: "u1",
    source: { kind: "GENERAL" },
  },
};

function setup() {
  const invoke = vi.fn(async (_channel: string, _envelope: unknown) => ({ ok: true }));
  const api = createBridgeApi({ invoke }, { rendererSessionId: "sess-1" });
  return { invoke, api };
}

function lookup(api: unknown, method: string): (...args: unknown[]) => Promise<unknown> {
  const [group, name] = method.split(".") as [string, string];
  const fn = (api as Record<string, Record<string, unknown>>)[group]?.[name];
  if (typeof fn !== "function") throw new Error(`missing ${method}`);
  return fn as (...args: unknown[]) => Promise<unknown>;
}

describe("createBridgeApi", () => {
  it("freezes the api and groups and exposes no transport", () => {
    const { api } = setup();
    expect(Object.isFrozen(api)).toBe(true);
    for (const group of Object.values(api)) expect(Object.isFrozen(group)).toBe(true);
    for (const key of ["invoke", "transport", "ipcRenderer"]) expect(key in api).toBe(false);
  });

  it("builds the envelope for shared.listIssues", async () => {
    const { api, invoke } = setup();
    await api.shared.listIssues({ path: { projectId: "p1" }, query: {} });
    const [channel, envelope] = invoke.mock.calls[0]!;
    expect(channel).toBe(BRIDGE_CHANNEL);
    expect(envelope).toMatchObject({
      bridgeVersion: 1,
      rendererSessionId: "sess-1",
      method: "shared.listIssues",
      timeoutMs: 30000,
    });
    expect((envelope as { requestId: string }).requestId).toMatch(UUID);
    expect(envelope).not.toHaveProperty("intentId");
  });

  it("uses injected randomUUID and timeout override", async () => {
    const invoke = vi.fn(async (_c: string, _e: unknown) => null);
    const api = createBridgeApi({ invoke }, { rendererSessionId: "s", randomUUID: () => "fixed" });
    await api.shared.listIssues({ path: { projectId: "p1" } }, { timeoutMs: 500 });
    expect(invoke.mock.calls[0]![1]).toMatchObject({ requestId: "fixed", timeoutMs: 500 });
  });

  it("keeps the configured session and creates a fresh request ID for each call", async () => {
    const invoke = vi.fn(async (_channel: string, _envelope: unknown) => null);
    const opts = { rendererSessionId: "sess-1" };
    const api = createBridgeApi({ invoke }, opts);
    opts.rendererSessionId = "sess-2";
    const payload = { path: { projectId: "p1" }, rendererSessionId: "forged" };
    await api.shared.listIssues(payload);
    await api.shared.listIssues(payload);
    const first = invoke.mock.calls[0]![1];
    const second = invoke.mock.calls[1]![1];
    expect(first).toMatchObject({ rendererSessionId: "sess-1", requestId: expect.stringMatching(UUID) });
    expect(second).toMatchObject({ rendererSessionId: "sess-1", requestId: expect.stringMatching(UUID) });
    expect(first).not.toEqual(second);
  });

  it("rejects mutations without intentId before invoking", async () => {
    const { api, invoke } = setup();
    await expect(api.shared.createIssue(createIssuePayload)).rejects.toThrow(/intentId/);
    expect(invoke).not.toHaveBeenCalled();
    await api.shared.createIssue(createIssuePayload, { intentId: "i1" });
    expect(invoke.mock.calls[0]![1]).toMatchObject({ intentId: "i1" });
  });

  it("strips Idempotency-Key and Authorization headers", async () => {
    const { api, invoke } = setup();
    const payload = {
      path: { projectId: "p" },
      header: { "Idempotency-Key": "x", authorization: "Bearer t", "X-Other": "keep" },
    };
    // Simulate an untyped renderer supplying headers excluded by the public API.
    await lookup(api, "shared.createIssue")(payload, { intentId: "i" });
    const sent = invoke.mock.calls[0]![1] as { payload: { header: object } };
    expect(sent.payload.header).toEqual({ "X-Other": "keep" });
    expect(payload.header["Idempotency-Key"]).toBe("x");
  });

  it("preserves success metadata and exposes the typed result inside the envelope", async () => {
    const result: BridgeResult<"shared.listIssues"> = { items: [], nextCursor: null };
    const frame = {
      bridgeVersion: 1,
      requestId: "request-1",
      rendererSessionId: "sess-1",
      method: "shared.listIssues",
      ok: true,
      statusCode: 200,
      result,
    };
    const api = createBridgeApi({ invoke: async () => frame }, {
      rendererSessionId: "sess-1",
      randomUUID: () => "request-1",
    });
    const response = await api.shared.listIssues({ path: { projectId: "p1" } });
    expect(response).toBe(frame);
    expect(response.ok).toBe(true);
    if (response.ok) {
      expectTypeOf(response.result).toEqualTypeOf<BridgeResult<"shared.listIssues">>();
      expect(response.result.items).toEqual([]);
    }
  });

  it("preserves error responses as a distinct branch without presenting them as result data", async () => {
    const frame = {
      bridgeVersion: 1,
      requestId: "request-1",
      rendererSessionId: "sess-1",
      method: "shared.listIssues",
      ok: false,
      statusCode: 403,
      error: {
        code: "CAPABILITY_NOT_ENABLED",
        message: "Synthetic error",
        correlationId: "correlation-1",
        retryable: false,
      },
    };
    const api = createBridgeApi({ invoke: async () => frame }, {
      rendererSessionId: "sess-1",
      randomUUID: () => "request-1",
    });
    const response = await api.shared.listIssues({ path: { projectId: "p1" } });
    expect(response).toBe(frame);
    expect(response.ok).toBe(false);
    if (!response.ok) {
      expectTypeOf(response.error.code).toEqualTypeOf<string>();
      expect(response.error.code).toBe("CAPABILITY_NOT_ENABLED");
      expect(response).not.toHaveProperty("result");
    }
  });

  it("reaches every registry method", async () => {
    const { api, invoke } = setup();
    for (const method of Object.keys(BRIDGE_REGISTRY) as BridgeMethod[]) {
      await lookup(api, method)({}, { intentId: "i" });
      expect(invoke.mock.lastCall![1]).toMatchObject({ method });
    }
    expect(invoke).toHaveBeenCalledTimes(Object.keys(BRIDGE_REGISTRY).length);
  });
});

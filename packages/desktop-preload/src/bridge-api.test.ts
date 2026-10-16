import { describe, expect, it, vi } from "vitest";
import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { BRIDGE_CHANNEL, createBridgeApi } from "./index.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
    await api.shared.listIssues({ path: { projectId: "p1" }, query: {} } as never);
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
    await api.shared.listIssues({} as never, { timeoutMs: 5 });
    expect(invoke.mock.calls[0]![1]).toMatchObject({ requestId: "fixed", timeoutMs: 5 });
  });

  it("rejects mutations without intentId before invoking", async () => {
    const { api, invoke } = setup();
    await expect(api.shared.createIssue({} as never)).rejects.toThrow(/intentId/);
    expect(invoke).not.toHaveBeenCalled();
    await api.shared.createIssue({} as never, { intentId: "i1" });
    expect(invoke.mock.calls[0]![1]).toMatchObject({ intentId: "i1" });
  });

  it("strips Idempotency-Key and Authorization headers", async () => {
    const { api, invoke } = setup();
    const payload = {
      path: { projectId: "p" },
      header: { "Idempotency-Key": "x", authorization: "Bearer t", "X-Other": "keep" },
    };
    await api.shared.createIssue(payload as never, { intentId: "i" });
    const sent = invoke.mock.calls[0]![1] as { payload: { header: object } };
    expect(sent.payload.header).toEqual({ "X-Other": "keep" });
    expect(payload.header["Idempotency-Key"]).toBe("x");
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

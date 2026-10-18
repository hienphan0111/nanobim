import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeMethod, BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { ResponseGate } from "@mach-bim/bridge-core/browser";
import type { BridgeCommand } from "@mach-bim/bridge-core/browser";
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

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";
const REQUEST = "33333333-3333-4333-8333-333333333333";

function listIssuesFrame(over: Record<string, unknown> = {}) {
  return {
    bridgeVersion: 1,
    requestId: REQUEST,
    rendererSessionId: SESSION,
    method: "shared.listIssues",
    ok: true,
    statusCode: 200,
    result: { items: [], nextCursor: null },
    ...over,
  };
}

function errorFrame(error: unknown) {
  const { result: _result, ...envelope } = listIssuesFrame();
  return { ...envelope, ok: false, statusCode: 403, error };
}

/** Answers every call with a valid `shared.listIssues` frame correlated to the envelope. */
function echoListIssues(_channel: string, envelope: unknown) {
  const { requestId } = envelope as Pick<BridgeCommand, "requestId">;
  return Promise.resolve(listIssuesFrame({ requestId }));
}

function setup() {
  const invoke = vi.fn(echoListIssues);
  const api = createBridgeApi({ invoke }, { rendererSessionId: SESSION });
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
      rendererSessionId: SESSION,
      method: "shared.listIssues",
      timeoutMs: 30000,
    });
    expect((envelope as { requestId: string }).requestId).toMatch(UUID);
    expect(envelope).not.toHaveProperty("intentId");
  });

  it("uses injected randomUUID and timeout override", async () => {
    const invoke = vi.fn(echoListIssues);
    const api = createBridgeApi({ invoke }, { rendererSessionId: SESSION, randomUUID: () => REQUEST });
    await api.shared.listIssues({ path: { projectId: "p1" } }, { timeoutMs: 500 });
    expect(invoke.mock.calls[0]![1]).toMatchObject({ requestId: REQUEST, timeoutMs: 500 });
  });

  it("keeps the configured session and creates a fresh request ID for each call", async () => {
    const invoke = vi.fn(echoListIssues);
    const opts = { rendererSessionId: SESSION };
    const api = createBridgeApi({ invoke }, opts);
    opts.rendererSessionId = "sess-2";
    const payload = { path: { projectId: "p1" }, rendererSessionId: "forged" };
    await api.shared.listIssues(payload);
    await api.shared.listIssues(payload);
    const first = invoke.mock.calls[0]![1];
    const second = invoke.mock.calls[1]![1];
    expect(first).toMatchObject({ rendererSessionId: SESSION, requestId: expect.stringMatching(UUID) });
    expect(second).toMatchObject({ rendererSessionId: SESSION, requestId: expect.stringMatching(UUID) });
    expect(first).not.toEqual(second);
  });

  it("rejects mutations without intentId before invoking", async () => {
    const { api, invoke } = setup();
    await expect(api.shared.createIssue(createIssuePayload)).rejects.toThrow(/intentId/);
    expect(invoke).not.toHaveBeenCalled();
    await api.shared.createIssue(createIssuePayload, { intentId: "i1" }).catch(() => undefined);
    expect(invoke.mock.calls[0]![1]).toMatchObject({ intentId: "i1" });
  });

  it("strips Idempotency-Key and Authorization headers", async () => {
    const { api, invoke } = setup();
    const payload = {
      path: { projectId: "p" },
      header: { "Idempotency-Key": "x", authorization: "Bearer t", "X-Other": "keep" },
    };
    // Simulate an untyped renderer supplying headers excluded by the public API.
    await lookup(api, "shared.createIssue")(payload, { intentId: "i" }).catch(() => undefined);
    const sent = invoke.mock.calls[0]![1] as { payload: { header: object } };
    expect(sent.payload.header).toEqual({ "X-Other": "keep" });
    expect(payload.header["Idempotency-Key"]).toBe("x");
  });

  it("preserves success metadata and exposes the typed result inside the envelope", async () => {
    const result: BridgeResult<"shared.listIssues"> = { items: [], nextCursor: null };
    const frame = listIssuesFrame({ result });
    const api = createBridgeApi({ invoke: async () => frame }, {
      rendererSessionId: SESSION,
      randomUUID: () => REQUEST,
    });
    const response = await api.shared.listIssues({ path: { projectId: "p1" } });
    expect(response).toEqual(frame);
    expect(response.ok).toBe(true);
    if (response.ok) {
      expectTypeOf(response.result).toEqualTypeOf<BridgeResult<"shared.listIssues">>();
      expect(response.result.items).toEqual([]);
    }
  });

  it("delivers the opaque etag of a shared success frame to the caller byte for byte", async () => {
    const frame = listIssuesFrame({ etag: '"v7"' });
    const api = createBridgeApi({ invoke: async () => frame }, {
      rendererSessionId: SESSION,
      randomUUID: () => REQUEST,
    });
    const response = await api.shared.listIssues({ path: { projectId: "p1" } });
    expect(response.ok).toBe(true);
    if (response.ok) {
      expectTypeOf(response.etag).toEqualTypeOf<string | undefined>();
      expect(response.etag).toBe('"v7"');
    }
  });

  it("rejects a shared success frame with an empty etag as INVALID_RESULT_FRAME", async () => {
    const api = createBridgeApi({ invoke: async () => listIssuesFrame({ etag: "" }) }, {
      rendererSessionId: SESSION,
      randomUUID: () => REQUEST,
    });
    await expect(api.shared.listIssues({ path: { projectId: "p1" } })).rejects.toMatchObject({
      code: "INVALID_RESULT_FRAME",
    });
  });

  it("preserves error responses as a distinct branch without presenting them as result data", async () => {
    const frame = {
      bridgeVersion: 1,
      requestId: REQUEST,
      rendererSessionId: SESSION,
      method: "shared.listIssues",
      ok: false,
      statusCode: 403,
      error: {
        code: "CAPABILITY_NOT_ENABLED",
        message: "Synthetic error",
        correlationId: "55555555-5555-4555-8555-555555555555",
        retryable: false,
      },
    };
    const api = createBridgeApi({ invoke: async () => frame }, {
      rendererSessionId: SESSION,
      randomUUID: () => REQUEST,
    });
    const response = await api.shared.listIssues({ path: { projectId: "p1" } });
    expect(response).toEqual(frame);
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
      await lookup(api, method)({}, { intentId: "i" }).catch(() => undefined);
      expect(invoke.mock.lastCall![1]).toMatchObject({ method });
    }
    expect(invoke).toHaveBeenCalledTimes(Object.keys(BRIDGE_REGISTRY).length);
  });

  describe("response gate", () => {
    const call = (invoke: () => Promise<unknown>, gate?: ResponseGate) =>
      createBridgeApi({ invoke }, { rendererSessionId: SESSION, randomUUID: () => REQUEST }, gate).shared.listIssues({
        path: { projectId: "p1" },
      });

    it("drops a frame from another session and rejects with SESSION_MISMATCH", async () => {
      await expect(call(async () => listIssuesFrame({ rendererSessionId: OTHER_SESSION }))).rejects.toMatchObject({
        code: "SESSION_MISMATCH",
      });
    });

    it("rejects a success frame with result null as INVALID_RESULT_FRAME", async () => {
      await expect(call(async () => listIssuesFrame({ result: null }))).rejects.toMatchObject({
        code: "INVALID_RESULT_FRAME",
      });
    });

    it.each([
      ["non-object", "junk"],
      ["null", null],
      ["success without result", (() => { const f = listIssuesFrame(); delete (f as Record<string, unknown>)["result"]; return f; })()],
      ["wrong shape result", listIssuesFrame({ result: { items: "x" } })],
      ["extra property", listIssuesFrame({ extra: 1 })],
      ["error without correlationId", errorFrame({ code: "X", message: "m", retryable: false })],
      ["error with empty body", errorFrame({})],
      ["other requestId", listIssuesFrame({ requestId: OTHER_SESSION })],
      ["other method", listIssuesFrame({ method: "shared.getEvents", result: { subscriptionId: REQUEST, cursor: null } })],
    ])("rejects malformed frame: %s", async (_name, frame) => {
      await expect(call(async () => frame)).rejects.toMatchObject({ code: "INVALID_RESULT_FRAME" });
    });

    it("removes the pending entry on every settlement path, leaving concurrent requests alone", async () => {
      const gate = new ResponseGate(SESSION);
      const OTHER_REQUEST = "44444444-4444-4444-8444-444444444444";
      const ids = [OTHER_REQUEST, REQUEST, REQUEST, REQUEST, REQUEST];
      let n = 0;
      let m = 0;
      let release!: (v: unknown) => void;
      const hang = new Promise<unknown>((resolve) => (release = resolve));
      const outcomes: Array<() => Promise<unknown>> = [
        () => hang,
        () => Promise.reject(new Error("transport")),
        async () => ({ junk: true }),
        async () => listIssuesFrame({ rendererSessionId: OTHER_SESSION }),
        async () => listIssuesFrame(),
      ];
      const api = createBridgeApi(
        { invoke: () => outcomes[m++]!() },
        { rendererSessionId: SESSION, randomUUID: () => ids[n++]! },
        gate,
      );
      const run = () => api.shared.listIssues({ path: { projectId: "p1" } });
      const inFlight = run();
      expect(gate.has(OTHER_REQUEST)).toBe(true);
      await expect(run()).rejects.toThrow("transport");
      expect(gate.has(REQUEST)).toBe(false);
      expect(gate.has(OTHER_REQUEST)).toBe(true);
      await expect(run()).rejects.toMatchObject({ code: "INVALID_RESULT_FRAME" });
      expect(gate.has(REQUEST)).toBe(false);
      expect(gate.has(OTHER_REQUEST)).toBe(true);
      await expect(run()).rejects.toMatchObject({ code: "SESSION_MISMATCH" });
      expect(gate.has(REQUEST)).toBe(false);
      expect(gate.has(OTHER_REQUEST)).toBe(true);
      await run();
      expect(gate.has(REQUEST)).toBe(false);
      expect(gate.has(OTHER_REQUEST)).toBe(true);
      release(listIssuesFrame({ requestId: OTHER_REQUEST }));
      await inFlight;
      expect(gate.has(OTHER_REQUEST)).toBe(false);
    });

    it("clears a timed-out request and ignores its late result without clearing a concurrent request", async () => {
      vi.useFakeTimers();
      try {
        const gate = new ResponseGate(SESSION);
        const otherRequest = "44444444-4444-4444-8444-444444444444";
        const ids = [REQUEST, otherRequest];
        const releases: Array<(frame: unknown) => void> = [];
        let nextId = 0;
        const api = createBridgeApi(
          { invoke: () => new Promise((resolve) => { releases.push(resolve); }) },
          { rendererSessionId: SESSION, randomUUID: () => ids[nextId++]! },
          gate,
        );
        const result = api.shared.listIssues({ path: { projectId: "p1" } }, { timeoutMs: 100 });
        const other = api.shared.listIssues({ path: { projectId: "p1" } });
        const assertion = expect(result).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });
        await vi.advanceTimersByTimeAsync(5100);
        await assertion;
        expect(gate.has(REQUEST)).toBe(false);
        expect(gate.has(otherRequest)).toBe(true);
        releases[0]!(listIssuesFrame({ requestId: otherRequest }));
        await vi.advanceTimersByTimeAsync(0);
        expect(gate.has(otherRequest)).toBe(true);
        releases[1]!(listIssuesFrame({ requestId: otherRequest }));
        await other;
        expect(gate.has(otherRequest)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

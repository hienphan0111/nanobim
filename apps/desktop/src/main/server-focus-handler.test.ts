import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { BridgeCommand, HandlerOutcome } from "@mach-bim/bridge-core";
import type { LocalRequestOutcome } from "./agent-link.js";
import { createServerFocusHandler } from "./server-focus-handler.js";

const example = (name: string) => JSON.parse(readFileSync(new URL(`../../../../docs/prd/contracts/examples/${name}.json`, import.meta.url), "utf8"));
const BRIDGE = example("desktop-focus-server-viewpoint") as BridgeCommand;
const VIEWPOINT = example("viewpoint");
const RESULT = example("focus-result");
const PROJECT = BRIDGE.payload["projectId"] as string;
const VIEWPOINT_ID = BRIDGE.payload["viewpointId"] as string;
const SENTINEL_VIEW = VIEWPOINT.target.viewUniqueId as string;
const SENTINEL_ELEMENT = VIEWPOINT.target.elementUniqueIds[0] as string;

const cmd = (payload: Record<string, unknown> = BRIDGE.payload): BridgeCommand => ({ ...BRIDGE, bridgeVersion: BRIDGE_VERSION, payload });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const withTarget = (extra: Record<string, unknown>) => ({ ...VIEWPOINT, target: { ...VIEWPOINT.target, ...extra } });
const errorOf = (o: HandlerOutcome) => {
  if (o.ok) throw new Error("expected failure");
  return o;
};

function setup(
  opts: {
    vp?: () => Response | Promise<Response>;
    agent?: (payload: object) => Promise<LocalRequestOutcome>;
    token?: string | undefined;
    state?: "READY" | "OFFLINE";
    clock?: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (h: unknown) => void };
    keys?: string[];
  } = {},
) {
  const logs: string[] = [];
  const backend = vi.fn(async (_url: string, _init: unknown) => opts.vp?.() ?? json(VIEWPOINT));
  const request = vi.fn(async (_m: string, payload: object) => (opts.agent ? opts.agent(payload) : ({ kind: "OK", result: RESULT } as LocalRequestOutcome)));
  const aborts: (() => void)[] = [];
  const keys = opts.keys ?? ["00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000a2"];
  let n = 0;
  const handler = createServerFocusHandler({
    agentState: () => opts.state ?? "READY",
    channel: () => ({ request }),
    backend: { baseUrl: "https://api.example", getAccessToken: () => ("token" in opts ? opts.token : "user-token"), fetch: backend as never },
    newKey: () => keys[n++ % keys.length]!,
    subscribeAbort: (abort) => {
      aborts.push(abort);
      return () => undefined;
    },
    log: (l) => logs.push(l),
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  return { handler, backend, request, logs, aborts };
}

describe("desktop.focusServerViewpoint handler", () => {
  it("reads the viewpoint with the session token and calls the agent with the contract payload", async () => {
    const t = setup();
    const out = await t.handler(cmd());
    expect(out).toEqual({ ok: true, statusCode: 200, result: RESULT });
    const [url, init] = t.backend.mock.calls[0]! as [string, { method: string; headers: Record<string, string> }];
    expect(url).toBe(`https://api.example/v2/projects/${PROJECT}/viewpoints/${VIEWPOINT_ID}`);
    expect(init.method).toBe("GET");
    expect(init.headers["Authorization"]).toBe("Bearer user-token");
    expect(t.request).toHaveBeenCalledTimes(1);
    const [method, sent] = t.request.mock.calls[0]!;
    expect(method).toBe("agent.focusTarget");
    expect(sent).toEqual({
      projectId: PROJECT,
      idempotencyKey: "00000000-0000-4000-8000-0000000000a1",
      expectedContext: BRIDGE.payload["expectedContext"],
      target: VIEWPOINT.target,
    });
  });

  it("uses a fresh idempotencyKey per call", async () => {
    const t = setup();
    await t.handler(cmd());
    await t.handler(cmd());
    const keys = t.request.mock.calls.map((c) => (c[1] as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("uses randomUUID keys by default", async () => {
    const request = vi.fn(async (): Promise<LocalRequestOutcome> => ({ kind: "OK", result: RESULT }));
    const handler = createServerFocusHandler({
      agentState: () => "READY",
      channel: () => ({ request }),
      backend: { baseUrl: "https://api.example", getAccessToken: () => "t", fetch: (async () => json(VIEWPOINT)) as never },
    });
    await handler(cmd());
    await handler(cmd());
    const keys = (request.mock.calls as unknown as [string, { idempotencyKey: string }][]).map((c) => c[1].idempotencyKey);
    expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each([
    ["a target", { ...BRIDGE.payload, target: VIEWPOINT.target }],
    ["an extra field", { ...BRIDGE.payload, extra: 1 }],
    ["an intentId-like field", { ...BRIDGE.payload, intentId: "x" }],
    ["a missing expectedContext", { projectId: PROJECT, viewpointId: VIEWPOINT_ID }],
  ])("rejects %s with VALIDATION_FAILED before any call", async (_n, payload) => {
    const t = setup();
    expect(errorOf(await t.handler(cmd(payload))).error.code).toBe("VALIDATION_FAILED");
    expect(t.backend).not.toHaveBeenCalled();
    expect(t.request).not.toHaveBeenCalled();
  });

  it("answers CAPABILITY_NOT_ENABLED without a token, before the backend", async () => {
    const t = setup({ token: undefined });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("CAPABILITY_NOT_ENABLED");
    expect(t.backend).not.toHaveBeenCalled();
  });

  it("maps a backend 404 to NOT_FOUND without calling the agent", async () => {
    const t = setup({ vp: () => json({ code: "NOT_FOUND", message: "m", correlationId: PROJECT, retryable: false }, 404) });
    const out = errorOf(await t.handler(cmd()));
    expect(out).toMatchObject({ statusCode: 404, error: { code: "NOT_FOUND" } });
    expect(t.request).not.toHaveBeenCalled();
  });

  it("forwards other backend errors unchanged", async () => {
    const t = setup({ vp: () => json({ code: "RATE_LIMITED", message: "slow", correlationId: PROJECT, retryable: true }, 429) });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 429, error: { code: "RATE_LIMITED", retryable: true } });
    expect(t.request).not.toHaveBeenCalled();
  });

  it.each([
    ["no target", (() => { const { target: _t, ...rest } = VIEWPOINT; return rest; })()],
    ["a sheet target", withTarget({ sheetUniqueId: "sheet-1" })],
    ["a viewport target", withTarget({ viewportUniqueId: "vp-1" })],
  ])("answers SCOPE_UNSUPPORTED for %s without an agent call", async (_n, body) => {
    const t = setup({ vp: () => json(body) });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("SCOPE_UNSUPPORTED");
    expect(t.request).not.toHaveBeenCalled();
  });

  it("answers CONTEXT_MISMATCH on a binding mismatch with zero agent calls", async () => {
    const other = { ...(BRIDGE.payload["expectedContext"] as object), bindingId: "00000000-0000-4000-8000-0000000000ff" };
    const t = setup();
    expect(errorOf(await t.handler(cmd({ ...BRIDGE.payload, expectedContext: other }))).error.code).toBe("CONTEXT_MISMATCH");
    expect(t.request).not.toHaveBeenCalled();
  });

  it("answers AGENT_UNAVAILABLE when the agent is not ready", async () => {
    const t = setup({ state: "OFFLINE" });
    expect(errorOf(await t.handler(cmd())).error.code).toBe("AGENT_UNAVAILABLE");
    expect(t.request).not.toHaveBeenCalled();
  });

  it.each(["FOCUS_FAILED", "REVIT_BUSY", "SNAPSHOT_STALE", "CONTEXT_MISMATCH"])("passes the agent code %s through", async (code) => {
    const t = setup({ agent: async () => ({ kind: "AGENT_ERROR", code }) });
    expect(errorOf(await t.handler(cmd())).error.code).toBe(code);
  });

  it("maps an agent DEADLINE_EXCEEDED reply to DEADLINE_EXCEEDED", async () => {
    const t = setup({ agent: async () => ({ kind: "AGENT_ERROR", code: "DEADLINE_EXCEEDED" }) });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 504, error: { code: "DEADLINE_EXCEEDED" } });
  });

  it("waits for the channel after a slow backend read without a second focus deadline", async () => {
    vi.useFakeTimers();
    try {
      let read!: (response: Response) => void;
      let release!: (outcome: LocalRequestOutcome) => void;
      const t = setup({
        vp: () => new Promise((resolve) => { read = resolve; }),
        agent: () => new Promise((resolve) => { release = resolve; }),
      });
      let settled = false;
      const pending = t.handler({ ...cmd(), timeoutMs: 30_000 });
      void pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(5_000);
      read(json(VIEWPOINT));
      await vi.advanceTimersByTimeAsync(0);
      expect(t.request).toHaveBeenCalledTimes(1);
      // Main's former 28-second timer must not cut short the channel's 25 seconds.
      await vi.advanceTimersByTimeAsync(24_999);
      expect(settled).toBe(false);
      release({ kind: "AGENT_ERROR", code: "DEADLINE_EXCEEDED" });
      expect(errorOf(await pending).error.code).toBe("DEADLINE_EXCEEDED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never reports success for an invalid agent reply", async () => {
    const violation = setup({ agent: async () => ({ kind: "PROTOCOL_VIOLATION" }) });
    expect(errorOf(await violation.handler(cmd())).error.code).toBe("INTERNAL");
    const invalid = setup({ agent: async () => ({ kind: "OK", result: { ...RESULT, extra: 1 } }) });
    expect(errorOf(await invalid.handler(cmd())).error.code).toBe("INTERNAL");
  });

  it.each(["renderer", "deadline"])("aborts the backend on %s cancellation before calling the agent", async (cause) => {
    vi.useFakeTimers();
    try {
      const t = setup();
      let signal!: AbortSignal;
      t.backend.mockImplementation(async (_url, init) => {
        signal = (init as { signal: AbortSignal }).signal;
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      });
      const pending = t.handler({ ...cmd(), timeoutMs: 30_000 });
      expect(signal.aborted).toBe(false);
      if (cause === "renderer") {
        for (const abort of t.aborts) abort();
      } else {
        await vi.advanceTimersByTimeAsync(28_000);
      }
      expect(errorOf(await pending).error.code).toBe(cause === "renderer" ? "CANCELLED" : "DEADLINE_EXCEEDED");
      expect(signal.aborted).toBe(true);
      expect(t.request).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for an already sent agent focus on abort and discards its reply", async () => {
    let release: (o: LocalRequestOutcome) => void = () => undefined;
    const t = setup({ agent: () => new Promise((resolve) => (release = resolve)) });
    const pending = t.handler(cmd());
    await vi.waitFor(() => expect(t.request).toHaveBeenCalled());
    let settled = false;
    void pending.then(() => { settled = true; });
    for (const abort of t.aborts) abort();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    release({ kind: "OK", result: RESULT });
    expect(errorOf(await pending).error.code).toBe("CANCELLED");
  });

  it("never logs the target, element ids or presigned URLs", async () => {
    const cases = [
      setup(),
      setup({ agent: async () => ({ kind: "AGENT_ERROR", code: "FOCUS_FAILED" }) }),
      setup({ agent: async () => ({ kind: "PROTOCOL_VIOLATION" }) }),
      setup({ agent: async () => { throw new Error(`boom ${SENTINEL_VIEW} ${SENTINEL_ELEMENT}`); } }),
    ];
    for (const t of cases) {
      await t.handler(cmd());
      for (const line of t.logs) {
        expect(line).not.toContain(SENTINEL_VIEW);
        expect(line).not.toContain(SENTINEL_ELEMENT);
      }
    }
    expect(cases[3]!.logs.length).toBeGreaterThan(0);
  });
});

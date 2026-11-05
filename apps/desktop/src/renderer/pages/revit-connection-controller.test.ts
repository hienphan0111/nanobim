import { describe, expect, it, vi } from "vitest";
import { validate } from "@mach-bim/contracts/browser";
import { RevitConnectionController, type RevitConnectionInput, type RevitContext } from "./revit-connection-controller.js";

const H = "a".repeat(64);
const AGENT = "b".repeat(64);
const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const ctx = (over: Record<string, unknown> = {}) => ({
  result: {
    contractVersion: "2.1", deviceId: "d", state: "READY", contexts: [], capabilities: [],
    checkedAt: "2026-11-02T10:00:00Z", workerBuildHash: AGENT, expectedAdapterBuildHash: H,
    adapterBuildHash: H, adapterContractVersion: "2.1", processId: 42, ...over,
  },
});
const err = (statusCode: number, code: string) => ({ statusCode, error: { code, message: "x" } });
const deferred = <T = unknown>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function setup(onContexts?: (c: RevitContext[]) => void) {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock = {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (h: unknown) => { timers.delete(h as number); },
  };
  let visible = true;
  const vcbs = new Set<() => void>();
  const visibility = {
    isVisible: () => visible,
    subscribe: (cb: () => void) => { vcbs.add(cb); return () => vcbs.delete(cb); },
  };
  const localHandshake = vi.fn(async (..._a: unknown[]) => ctx());
  const localContext = vi.fn(async (..._a: unknown[]) => ctx());
  let counter = 0;
  let intent = 0;
  const refreshBootstrap = vi.fn();
  const c = new RevitConnectionController({
    api: { localHandshake, localContext } as never,
    clock, visibility,
    randomBytes: (n) => new Uint8Array(n).fill(++counter),
    newIntentId: () => `i${++intent}`,
    refreshBootstrap,
    onContexts,
  });
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].fn();
      await flush();
    }
    now = end;
    await flush();
  };
  const setVisible = async (v: boolean) => { visible = v; for (const cb of [...vcbs]) cb(); await flush(); };
  const input: RevitConnectionInput = { agentState: "READY", agentBuildHash: AGENT, projectId: P1, expectedHash: H };
  const go = async (over: Partial<RevitConnectionInput> = {}) => { c.update({ ...input, ...over }); await flush(); };
  return { c, timers, vcbs, localHandshake, localContext, refreshBootstrap, advance, setVisible, go };
}

describe("RevitConnectionController", () => {
  it.each(["STARTING", "OFFLINE", "INCOMPATIBLE"] as const)("not ready for %s", async (agentState) => {
    const s = setup();
    await s.go({ agentState });
    expect(s.c.getState()).toEqual({ kind: "AGENT_NOT_READY", agentState });
    expect(s.localHandshake).not.toHaveBeenCalled();
  });

  it("not ready when agentBuildHash is null", async () => {
    const s = setup();
    await s.go({ agentBuildHash: null });
    expect(s.c.getState().kind).toBe("AGENT_NOT_READY");
    expect(s.localHandshake).not.toHaveBeenCalled();
  });

  it.each([null, "", "xyz"])("needs expected hash for %j", async (expectedHash) => {
    const s = setup();
    await s.go({ expectedHash });
    expect(s.c.getState()).toEqual({ kind: "NEEDS_EXPECTED_HASH" });
    expect(s.localHandshake).not.toHaveBeenCalled();
  });

  it("sends a contract-valid handshake with distinct nonces", async () => {
    const s = setup();
    await s.go();
    const [payload] = s.localHandshake.mock.calls[0] as [{ header: unknown; body: { nonce: string } }];
    expect(payload).toEqual({
      header: {},
      body: { workerBuildHash: AGENT, expectedAdapterBuildHash: H, adapterContractVersion: "2.1", nonce: payload.body.nonce, projectId: P1 },
    });
    expect(payload.body.nonce).toMatch(/^[a-f0-9]{64}$/);
    expect(validate("bridge-handshake-request", payload.body).ok).toBe(true);
    s.c.recheck();
    await flush();
    const second = (s.localHandshake.mock.calls[1] as [{ body: { nonce: string } }])[0];
    expect(second.body.nonce).not.toBe(payload.body.nonce);
  });

  it("shows CHECKING then RESULT for each state", async () => {
    for (const state of ["READY", "NO_REVIT", "BUSY", "UNSUPPORTED", "RESTART_REVIT_REQUIRED"]) {
      const s = setup();
      const d = deferred();
      s.localHandshake.mockReturnValueOnce(d.promise as never);
      await s.go();
      expect(s.c.getState()).toEqual({ kind: "CHECKING" });
      d.resolve(ctx({ state }));
      await flush();
      expect(s.c.getState()).toEqual({
        kind: "RESULT", state, adapterBuildHash: H, processId: 42, contextCount: 0, checkedAt: "2026-11-02T10:00:00Z", stale: false,
      });
    }
  });

  it("exposes only the context count, never documentKey or bindingId", async () => {
    const s = setup();
    const contexts = [1, 2].map((i) => ({
      bindingId: `SENTINEL-BINDING-${i}`, sessionId: "s", documentKey: `SENTINEL-DOC-${i}`, epoch: 1, revitBuild: "2025",
    }));
    s.localHandshake.mockResolvedValueOnce(ctx({ contexts }));
    await s.go();
    const view = s.c.getState();
    expect(view).toMatchObject({ kind: "RESULT", contextCount: 2 });
    expect(JSON.stringify(view)).not.toContain("SENTINEL");
  });

  it("polls every 15 s while visible, never hidden, immediately on show", async () => {
    const s = setup();
    await s.go();
    await s.advance(14_999);
    expect(s.localContext).not.toHaveBeenCalled();
    await s.advance(1);
    expect(s.localContext).toHaveBeenCalledTimes(1);
    await s.advance(15_000);
    expect(s.localContext).toHaveBeenCalledTimes(2);
    await s.setVisible(false);
    expect(s.timers.size).toBe(0);
    await s.advance(60_000);
    expect(s.localContext).toHaveBeenCalledTimes(2);
    await s.setVisible(true);
    expect(s.localContext).toHaveBeenCalledTimes(3);
    await s.advance(15_000);
    expect(s.localContext).toHaveBeenCalledTimes(4);
    const ids = s.localContext.mock.calls.map((c) => (c[1] as { intentId: string }).intentId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("goes stale after 45 s without a reply and recovers", async () => {
    const s = setup();
    await s.go();
    s.localContext.mockRejectedValue(new Error("down"));
    await s.advance(44_999);
    expect((s.c.getState() as { stale: boolean }).stale).toBe(false);
    await s.advance(1);
    expect(s.c.getState()).toMatchObject({ kind: "RESULT", stale: true, processId: 42 });
    s.localContext.mockResolvedValue(ctx() as never);
    await s.advance(15_000);
    expect(s.c.getState()).toMatchObject({ kind: "RESULT", stale: false });
  });

  it("re-handshakes once on LOCAL_HANDSHAKE_REQUIRED, then stops after a second", async () => {
    const s = setup();
    await s.go();
    s.localContext.mockResolvedValueOnce(err(409, "LOCAL_HANDSHAKE_REQUIRED") as never);
    await s.advance(15_000);
    expect(s.localHandshake).toHaveBeenCalledTimes(2);
    expect(s.localContext).toHaveBeenCalledTimes(2);
    expect(s.c.getState().kind).toBe("RESULT");

    s.localContext.mockResolvedValue(err(409, "LOCAL_HANDSHAKE_REQUIRED") as never);
    await s.advance(15_000);
    expect(s.localHandshake).toHaveBeenCalledTimes(3);
    expect(s.localContext).toHaveBeenCalledTimes(4);
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "UNKNOWN" });
    await s.advance(60_000);
    expect(s.localContext).toHaveBeenCalledTimes(4);
    expect(s.timers.size).toBe(0);
    s.localContext.mockResolvedValue(ctx() as never);
    s.c.recheck();
    await flush();
    expect(s.c.getState().kind).toBe("RESULT");
  });

  it.each([
    ["projectId", { projectId: P2 }, { projectId: P2 }],
    ["expectedHash", { expectedHash: "c".repeat(64) }, { expectedAdapterBuildHash: "c".repeat(64) }],
    ["agentBuildHash", { agentBuildHash: "d".repeat(64) }, { workerBuildHash: "d".repeat(64) }],
  ])("drops a late reply after %s changes", async (_n, change, expectedBody) => {
    const s = setup();
    const old = deferred();
    s.localHandshake.mockReturnValueOnce(old.promise as never);
    await s.go();
    await s.go(change);
    expect(s.localHandshake).toHaveBeenCalledTimes(2);
    const body = (s.localHandshake.mock.calls[1] as [{ body: Record<string, unknown> }])[0].body;
    expect(body).toMatchObject(expectedBody);
    const seen: unknown[] = [];
    s.c.subscribe(() => seen.push(s.c.getState()));
    old.resolve(ctx({ processId: 1 }));
    await flush();
    expect(seen).toEqual([]);
    expect(s.c.getState()).toMatchObject({ processId: 42 });
  });

  it("resolves out-of-order replies to the newest generation", async () => {
    const s = setup();
    const a = deferred();
    const b = deferred();
    s.localHandshake.mockReturnValueOnce(a.promise as never).mockReturnValueOnce(b.promise as never);
    await s.go();
    await s.go({ projectId: P2 });
    b.resolve(ctx({ processId: 2 }));
    await flush();
    a.resolve(ctx({ processId: 1 }));
    await flush();
    expect(s.c.getState()).toMatchObject({ processId: 2 });
  });

  it("reuses intent and body after a rejection, releases after a 4xx", async () => {
    const s = setup();
    s.localHandshake.mockRejectedValueOnce(new Error("x"));
    await s.go();
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "UNKNOWN" });
    await s.advance(15_000);
    const [c1, c2] = s.localHandshake.mock.calls as [[{ body: unknown }, { intentId: string }], [{ body: unknown }, { intentId: string }]];
    expect(c2[1].intentId).toBe(c1[1].intentId);
    expect(c2[0]).toEqual(c1[0]);

    s.localContext.mockResolvedValueOnce(err(400, "VALIDATION_FAILED") as never);
    await s.advance(15_000);
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "INVALID" });
    s.localContext.mockRejectedValueOnce(new Error("x"));
    await s.advance(15_000);
    await s.advance(15_000);
    const ids = s.localContext.mock.calls.map((c) => (c[1] as { intentId: string }).intentId);
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids[2]).toBe(ids[1]);
  });

  it("keeps the result on 5xx and shows AGENT_UNAVAILABLE before any result", async () => {
    const s = setup();
    s.localHandshake.mockResolvedValueOnce(err(503, "AGENT_UNAVAILABLE") as never);
    await s.go();
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "AGENT_UNAVAILABLE" });
    await s.advance(15_000);
    expect(s.c.getState().kind).toBe("RESULT");
    s.localContext.mockResolvedValueOnce(err(503, "AGENT_UNAVAILABLE") as never);
    await s.advance(15_000);
    expect(s.c.getState().kind).toBe("RESULT");
  });

  it.each([
    [409, "DEVICE_NOT_ENROLLED", "DEVICE_NOT_ENROLLED"],
    [409, "AGENT_BUILD_HASH_MISMATCH", "AGENT_BUILD_HASH_MISMATCH"],
    [403, "CAPABILITY_NOT_ENABLED", "SIGNED_OUT"],
    [400, "VALIDATION_FAILED", "INVALID"],
    [404, "WHATEVER", "UNKNOWN"],
  ])("maps %i %s to %s", async (status, code, kind) => {
    const s = setup();
    s.localHandshake.mockResolvedValueOnce(err(status, code) as never);
    await s.go();
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: kind });
  });

  it("refreshes bootstrap once per generation on a build hash mismatch", async () => {
    const s = setup();
    s.localHandshake.mockResolvedValue(err(409, "AGENT_BUILD_HASH_MISMATCH") as never);
    await s.go();
    await s.advance(30_000);
    expect(s.refreshBootstrap).toHaveBeenCalledTimes(1);
    s.c.recheck();
    await flush();
    expect(s.refreshBootstrap).toHaveBeenCalledTimes(2);
  });

  it("dispose clears timers and subscriptions and silences late replies", async () => {
    const s = setup();
    const d = deferred();
    s.localHandshake.mockReturnValueOnce(d.promise as never);
    await s.go();
    const listener = vi.fn();
    s.c.subscribe(listener);
    s.c.dispose();
    expect(s.timers.size).toBe(0);
    expect(s.vcbs.size).toBe(0);
    d.resolve(ctx());
    await flush();
    await s.setVisible(false);
    await s.setVisible(true);
    expect(listener).not.toHaveBeenCalled();
    expect(s.localContext).not.toHaveBeenCalled();
  });

  it("never opens modals", async () => {
    const alert = vi.fn();
    const confirm = vi.fn();
    vi.stubGlobal("window", { alert, confirm });
    const s = setup();
    s.localHandshake.mockResolvedValueOnce(err(409, "DEVICE_NOT_ENROLLED") as never);
    await s.go();
    expect(alert).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  describe("onContexts", () => {
    const contexts = [1, 2].map((i) => ({
      bindingId: `b${i}`, sessionId: "s", documentKey: `d${i}`, epoch: 1, revitBuild: "2025",
    }));

    it("fires with the contexts of every successful poll, even when deep-equal", async () => {
      const calls: RevitContext[][] = [];
      const s = setup((c) => calls.push(c));
      const equalContexts = contexts.map((c) => ({ ...c }));
      const pending = deferred<ReturnType<typeof ctx>>();
      s.localHandshake.mockResolvedValue(ctx({ contexts }));
      s.localContext.mockImplementationOnce(() => pending.promise);
      s.localContext.mockResolvedValue(ctx({ contexts: equalContexts }));
      await s.go();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toBe(contexts);
      await s.advance(15_000);
      expect(calls).toHaveLength(1);
      pending.resolve(ctx({ contexts }));
      await flush();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toBe(contexts);
      await s.advance(15_000);
      expect(calls).toHaveLength(3);
      expect(calls[2]).toBe(equalContexts);
      expect(calls[2]).toEqual(contexts);
      expect(s.localContext).toHaveBeenCalledTimes(2);
    });

    it.each([
      { agentState: "OFFLINE" as const },
      { expectedHash: null },
    ])("clears contexts once when leaving RESULT for %j", async (input) => {
      const calls: RevitContext[][] = [];
      const s = setup((c) => calls.push(c));
      s.localHandshake.mockResolvedValue(ctx({ contexts }));
      await s.go();
      calls.length = 0;
      await s.go(input);
      await s.go(input);
      await s.advance(30_000);
      expect(calls).toEqual([[]]);
    });

    it("fires [] once when leaving RESULT, not again while the view stays non-RESULT", async () => {
      const calls: unknown[][] = [];
      const s = setup((c) => calls.push(c));
      s.localHandshake.mockResolvedValue(ctx({ contexts }));
      await s.go();
      calls.length = 0;
      s.localHandshake.mockResolvedValue(err(503, "AGENT_UNAVAILABLE") as never);
      s.c.recheck();
      await flush();
      expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "AGENT_UNAVAILABLE" });
      expect(calls).toEqual([[]]);
      await s.advance(45_000);
      expect(calls).toEqual([[]]);
    });

    it("fires [] on a verdict error after RESULT", async () => {
      const calls: unknown[][] = [];
      const s = setup((c) => calls.push(c));
      s.localHandshake.mockResolvedValue(ctx({ contexts }));
      s.localContext.mockResolvedValue(err(409, "DEVICE_NOT_ENROLLED") as never);
      await s.go();
      calls.length = 0;
      await s.advance(15_000);
      expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "DEVICE_NOT_ENROLLED" });
      expect(calls).toEqual([[]]);
    });

    it("fires [] on a project change while CHECKING, and drops the old handshake reply", async () => {
      const calls: unknown[][] = [];
      const s = setup((c) => calls.push(c));
      const late = deferred();
      s.localHandshake.mockImplementationOnce(() => late.promise as never);
      s.localHandshake.mockResolvedValue(ctx({ contexts: [contexts[0]] }));
      await s.go();
      expect(calls).toEqual([]);
      await s.go({ projectId: P2 });
      expect(calls).toEqual([[], [contexts[0]]]);
      late.resolve(ctx({ contexts }));
      await flush();
      expect(calls).toEqual([[], [contexts[0]]]);
    });

    it("clears RESULT on a project change before new contexts and drops the old context reply", async () => {
      const calls: RevitContext[][] = [];
      const s = setup((c) => calls.push(c));
      const late = deferred<ReturnType<typeof ctx>>();
      const next = deferred<ReturnType<typeof ctx>>();
      const nextContexts = contexts.slice(0, 1);
      s.localHandshake.mockResolvedValueOnce(ctx({ contexts }));
      s.localHandshake.mockImplementationOnce(() => next.promise);
      s.localContext.mockImplementationOnce(() => late.promise);
      await s.go();
      await s.advance(15_000);
      calls.length = 0;
      await s.go({ projectId: P2 });
      expect(calls).toEqual([[]]);
      late.resolve(ctx({ contexts }));
      await flush();
      expect(calls).toEqual([[]]);
      next.resolve(ctx({ contexts: nextContexts }));
      await flush();
      expect(calls).toEqual([[], nextContexts]);
      expect(calls[1]).toBe(nextContexts);
    });

    it("does not add localContext calls", async () => {
      const count = async (withProp: boolean) => {
        const s = setup(withProp ? () => undefined : undefined);
        await s.go();
        await s.advance(30_000);
        const n = s.localContext.mock.calls.length;
        expect(n).toBe(2);
        s.c.dispose();
        return n;
      };
      expect(await count(true)).toBe(await count(false));
    });
  });
});

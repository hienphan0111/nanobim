import { describe, expect, it, vi } from "vitest";
import { SnapshotController, SNAPSHOT_POLL_INTERVAL_MS as POLL } from "./snapshot-controller.js";
import { snapshotScopeHash } from "./snapshot-scope-hash.js";

const P = "11111111-1111-4111-8111-111111111111";
const ctx = { bindingId: "b1", sessionId: "s1", documentKey: "k1", epoch: 3, revitBuild: "25.0" };
const err = (statusCode: number, code: string) => ({ statusCode, error: { code, message: "x" } });
const cov = (read: number, expected = 100) => ({ expected, read, unsupported: 0, failed: 0 });
const els = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => ({ uniqueId: `u${from + i}`, documentKey: "k1", linkInstancePath: [], parameters: [] }));
let HASH = "";
const page = (over: Record<string, unknown> = {}) => ({
  result: {
    snapshotId: "snap1", state: "READING", epochStart: 3, epochEnd: 3, scopeHash: HASH,
    nextCursor: "c1", elements: [], coverage: cov(0), ...over,
  },
});
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); for (let k = 0; k < 3; k++) await new Promise((r) => setTimeout(r, 1)); for (let i = 0; i < 30; i++) await Promise.resolve(); };
const RUN = { kind: "SELECTED_ELEMENTS", elementRefs: [], fields: ["builtin:ALL_MODEL_MARK"] } as const;

async function setup() {
  HASH = await snapshotScopeHash({ kind: "SELECTED_ELEMENTS", elementRefs: [], includeLinks: false, fields: RUN.fields });
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock = {
    setTimeout: (fn: () => void, ms: number) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (h: unknown) => { timers.delete(h as number); },
  };
  let visible = true;
  const vcbs = new Set<() => void>();
  const visibility = { isVisible: () => visible, subscribe: (cb: () => void) => { vcbs.add(cb); return () => vcbs.delete(cb); } };
  const startSnapshot = vi.fn(async (..._a: unknown[]): Promise<unknown> => page());
  const getSnapshotPage = vi.fn(async (..._a: unknown[]): Promise<unknown> => page({ state: "COMPLETE", nextCursor: null }));
  let intent = 0;
  const c = new SnapshotController({
    api: { startSnapshot, getSnapshotPage } as never, clock, visibility, newIntentId: () => `i${++intent}`,
  });
  c.setTarget({ projectId: P, context: ctx });
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); now = Math.max(now, next[1].at); next[1].fn(); await flush();
    }
    now = end;
  };
  const setVisible = async (v: boolean) => { visible = v; vcbs.forEach((f) => f()); await flush(); };
  const run = async () => { c.run(RUN); await flush(); };
  return { c, startSnapshot, getSnapshotPage, advance, setVisible, run, timers, vcbs };
}

describe("SnapshotController", () => {
  it("sends the picked context verbatim with the scope hash", async () => {
    const s = await setup(); await s.run();
    const [req, opts] = s.startSnapshot.mock.calls[0] as [any, any];
    expect(req.path).toEqual({ projectId: P });
    // The renderer may not set Idempotency-Key; main derives it from intentId.
    expect(req.header).toEqual({});
    expect(opts).toEqual({ intentId: "i1" });
    expect(req.body.expectedContext).toEqual(ctx);
    expect(req.body.scope).toEqual({ kind: "SELECTED_ELEMENTS", elementRefs: [], includeLinks: false, scopeHash: HASH });
    expect(req.body.fields).toEqual(RUN.fields);
    expect(s.c.getState()).toEqual({ kind: "READING", read: 0, expected: 100 });
  });

  it("polls 500 ms after each reply, not before", async () => {
    const s = await setup();
    s.getSnapshotPage.mockResolvedValueOnce(page({ nextCursor: "c2", coverage: cov(10) }));
    await s.run();
    await s.advance(POLL - 1);
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
    await s.advance(1);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
    expect((s.getSnapshotPage.mock.calls[0]![0] as any)).toEqual({ path: { projectId: P, snapshotId: "snap1" }, query: { cursor: "c1" } });
    await s.advance(POLL - 1);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
    await s.advance(1);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(2);
    expect((s.getSnapshotPage.mock.calls[1]![0] as any).query.cursor).toBe("c2");
  });

  it("does not schedule while hidden and polls 500 ms after becoming visible", async () => {
    const s = await setup();
    await s.setVisible(false);
    await s.run();
    await s.advance(10_000);
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
    await s.setVisible(true);
    await s.advance(POLL - 1);
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
    await s.advance(1);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
  });

  it("ends with DONE and concatenated elements", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValueOnce(page({ elements: els(2) }));
    s.getSnapshotPage.mockResolvedValueOnce(page({ state: "COMPLETE", nextCursor: null, elements: els(2, 2), coverage: cov(4, 4) }));
    await s.run(); await s.advance(POLL);
    const v = s.c.getState() as any;
    expect(v.kind).toBe("DONE");
    expect(v.state).toBe("COMPLETE");
    expect(v.elements.map((e: any) => e.uniqueId)).toEqual(["u0", "u1", "u2", "u3"]);
    expect(v).toMatchObject({ epochStart: 3, epochEnd: 3, coverage: cov(4, 4) });
    await s.advance(5000);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
    expect(s.timers.size).toBe(0);
  });

  it("first reply already terminal gives DONE with no poll", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValueOnce(page({ state: "COMPLETE", nextCursor: null, elements: els(1) }));
    await s.run(); await s.advance(5000);
    expect(s.c.getState().kind).toBe("DONE");
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
  });

  it("passes PARTIAL through", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValueOnce(page({ state: "PARTIAL", nextCursor: null, coverage: { expected: 5, read: 3, unsupported: 0, failed: 2 } }));
    await s.run();
    expect(s.c.getState()).toMatchObject({ kind: "DONE", state: "PARTIAL", coverage: { expected: 5, read: 3, unsupported: 0, failed: 2 } });
  });

  it.each(["STALE", "FAILED"])("%s page holds no elements", async (state) => {
    const s = await setup();
    s.startSnapshot.mockResolvedValueOnce(page({ elements: els(2) }));
    s.getSnapshotPage.mockResolvedValueOnce(page({ state, nextCursor: null, elements: els(1, 2), epochEnd: 4 }));
    await s.run(); await s.advance(POLL);
    expect(s.c.getState()).toMatchObject({ kind: "DONE", state, elements: [], epochEnd: 4 });
  });

  it("accepts 10 000 elements over pages and rejects one more", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValueOnce(page({ elements: els(5000) }));
    s.getSnapshotPage
      .mockResolvedValueOnce(page({ elements: els(5000, 5000), state: "COMPLETE", nextCursor: null }));
    await s.run(); await s.advance(POLL);
    expect((s.c.getState() as any).elements).toHaveLength(10_000);

    const t = await setup();
    t.startSnapshot.mockResolvedValueOnce(page({ elements: els(5000) }));
    t.getSnapshotPage.mockResolvedValueOnce(page({ elements: els(5001, 5000), nextCursor: "c2" }));
    await t.run(); await t.advance(POLL);
    expect(t.c.getState()).toEqual({ kind: "ERROR", errorKind: "INVALID" });
    await t.advance(5000);
    expect(t.getSnapshotPage).toHaveBeenCalledTimes(1);
  });

  it("READING with null cursor, changed snapshotId or scopeHash is INVALID", async () => {
    for (const over of [{ nextCursor: null }, { snapshotId: "other" }, { scopeHash: "zz" }]) {
      const s = await setup();
      s.getSnapshotPage.mockResolvedValueOnce(page(over));
      await s.run(); await s.advance(POLL);
      expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "INVALID" });
    }
  });

  it("drops late replies after setTarget changes", async () => {
    for (const next of [null, { projectId: "other", context: ctx }, { projectId: P, context: { ...ctx, epoch: 4 } }]) {
      const s = await setup();
      let resolve!: (v: unknown) => void;
      s.startSnapshot.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      s.c.run(RUN); await flush();
      expect(s.c.getState().kind).toBe("STARTING");
      s.c.setTarget(next);
      expect(s.c.getState().kind).toBe("IDLE");
      resolve(page({ state: "COMPLETE", nextCursor: null }));
      await flush(); await s.advance(5000);
      expect(s.c.getState().kind).toBe("IDLE");
      expect(s.getSnapshotPage).not.toHaveBeenCalled();
    }
  });

  it("setTarget cancels the poll timer", async () => {
    const s = await setup(); await s.run();
    s.c.setTarget({ projectId: "other", context: ctx });
    await s.advance(5000);
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
  });

  it("ignores a second run while reading", async () => {
    const s = await setup(); await s.run();
    s.c.run(RUN); await flush();
    expect(s.c.isRunning()).toBe(true);
    expect(s.startSnapshot).toHaveBeenCalledTimes(1);
  });

  it("retries a transport failure with the identical key and body", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValueOnce(err(503, "AGENT_UNAVAILABLE"));
    await s.run();
    expect(s.startSnapshot).toHaveBeenCalledTimes(2);
    expect(s.startSnapshot.mock.calls[1]).toEqual(s.startSnapshot.mock.calls[0]);
    expect(s.c.getState().kind).toBe("READING");
  });

  it("a second transport failure on start is an error", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValue(err(503, "AGENT_UNAVAILABLE"));
    await s.run();
    expect(s.startSnapshot).toHaveBeenCalledTimes(2);
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "AGENT_UNAVAILABLE" });
  });

  it("a verdict is not retried and the next run takes a new id", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValueOnce(err(409, "REVIT_BUSY"));
    await s.run();
    expect(s.startSnapshot).toHaveBeenCalledTimes(1);
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "REVIT_BUSY" });
    await s.run();
    expect((s.startSnapshot.mock.calls[1]![1] as any).intentId).toBe("i2");
  });

  it("two successful runs use different ids", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValue(page({ state: "COMPLETE", nextCursor: null }));
    await s.run(); await s.run();
    const keys = s.startSnapshot.mock.calls.map((c) => (c[1] as any).intentId);
    expect(keys).toEqual(["i1", "i2"]);
  });

  it("SNAPSHOT_STALE on page 3 discards all elements", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValueOnce(page({ elements: els(2) }));
    s.getSnapshotPage
      .mockResolvedValueOnce(page({ elements: els(2, 2), nextCursor: "c2" }))
      .mockResolvedValueOnce(err(409, "SNAPSHOT_STALE"));
    await s.run(); await s.advance(POLL); await s.advance(POLL);
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "SNAPSHOT_STALE" });
    await s.advance(5000);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(2);
  });

  it("retries a poll transport failure once on the same cursor, then gives AGENT_UNAVAILABLE", async () => {
    const s = await setup();
    s.getSnapshotPage.mockResolvedValue(err(503, "AGENT_UNAVAILABLE"));
    await s.run(); await s.advance(POLL);
    expect(s.c.getState().kind).toBe("READING");
    await s.advance(POLL);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(2);
    expect((s.getSnapshotPage.mock.calls[1]![0] as any).query.cursor).toBe("c1");
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "AGENT_UNAVAILABLE" });
  });

  it.each([
    [409, "CONTEXT_MISMATCH", "CONTEXT_MISMATCH"],
    [409, "SNAPSHOT_STALE", "SNAPSHOT_STALE"],
    [409, "REVIT_BUSY", "REVIT_BUSY"],
    [409, "SCOPE_UNSUPPORTED", "SCOPE_UNSUPPORTED"],
    [409, "LOCAL_HANDSHAKE_REQUIRED", "LOCAL_HANDSHAKE_REQUIRED"],
    [409, "DEVICE_NOT_ENROLLED", "DEVICE_NOT_ENROLLED"],
    [404, "NOT_FOUND", "NOT_FOUND"],
    [410, "CURSOR_INVALID", "CURSOR_INVALID"],
    [403, "CAPABILITY_NOT_ENABLED", "SIGNED_OUT"],
    [400, "INVALID_REQUEST", "INVALID"],
    [400, "WHATEVER", "INVALID"],
    [409, "IDEMPOTENCY_CONFLICT", "UNKNOWN"],
    [418, "TEAPOT", "UNKNOWN"],
  ])("maps %i %s to %s", async (status, code, kind) => {
    const s = await setup();
    s.startSnapshot.mockResolvedValueOnce(err(status, code));
    await s.run();
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: kind });
  });

  it("maps a 503 AGENT_UNAVAILABLE on start after retry", async () => {
    const s = await setup();
    s.startSnapshot.mockResolvedValue(err(503, "AGENT_UNAVAILABLE"));
    await s.run();
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "AGENT_UNAVAILABLE" });
  });

  it("dispose clears timers and makes no later call", async () => {
    const s = await setup(); await s.run();
    s.c.dispose();
    expect(s.timers.size).toBe(0);
    await s.advance(5000);
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
    expect(s.vcbs.size).toBe(0);
  });
});

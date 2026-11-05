import { describe, expect, it, vi } from "vitest";
import type { BridgeResponse } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import {
  SnapshotController,
  SNAPSHOT_POLL_INTERVAL_MS as POLL,
  type SnapshotApi,
  type SnapshotClock,
  type SnapshotRunInput,
  type SnapshotTarget,
} from "./snapshot-controller.js";
import { snapshotScopeHash } from "./snapshot-scope-hash.js";
import type { RevitContext } from "./revit-connection-controller.js";

type Page = BridgeResult<"local.startSnapshot">;
type StartResponse = BridgeResponse<"local.startSnapshot">;
type PageResponse = BridgeResponse<"local.getSnapshotPage">;

const P = "11111111-1111-4111-8111-111111111111";
const ctx: RevitContext = { bindingId: "b1", sessionId: "s1", documentKey: "k1", epoch: 3, revitBuild: "25.0" };
const RUN: SnapshotRunInput = { kind: "SELECTED_ELEMENTS", elementRefs: [], fields: ["builtin:ALL_MODEL_MARK"] };
const HASH = "hash-1";
const frameBase = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;

const cov = (read: number, expected = 100) => ({ expected, read, unsupported: 0, failed: 0 });
const els = (n: number, from = 0): Page["elements"] =>
  Array.from({ length: n }, (_, i) => ({ uniqueId: `u${from + i}`, documentKey: "k1", linkInstancePath: [], parameters: [] }));
const pageOf = (over: Partial<Page> = {}): Page => ({
  snapshotId: "snap1", state: "READING", epochStart: 3, epochEnd: 3, scopeHash: HASH,
  nextCursor: "c1", elements: [], coverage: cov(0), ...over,
});
const okStart = (over: Partial<Page> = {}): StartResponse => ({
  ...frameBase, method: "local.startSnapshot", ok: true, statusCode: 200, result: pageOf(over),
});
const okPage = (over: Partial<Page> = {}): PageResponse => ({
  ...frameBase, method: "local.getSnapshotPage", ok: true, statusCode: 200, result: pageOf(over),
});
const fail = (statusCode: number, code: string) => ({
  ...frameBase, method: "x", ok: false as const, statusCode,
  error: { code, message: "x", correlationId: "c", retryable: false },
});

/** Resolves pending promise chains without touching real time. */
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

function setup() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: SnapshotClock<number> = {
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (h) => { timers.delete(h); },
  };
  let visible = true;
  const vcbs = new Set<() => void>();
  const visibility = { isVisible: () => visible, subscribe: (cb: () => void) => { vcbs.add(cb); return () => { vcbs.delete(cb); }; } };
  const startSnapshot = vi.fn<SnapshotApi["startSnapshot"]>(async () => okStart());
  const getSnapshotPage = vi.fn<SnapshotApi["getSnapshotPage"]>(async () => okPage({ state: "COMPLETE", nextCursor: null }));
  let intent = 0;
  const c = new SnapshotController({
    api: { startSnapshot, getSnapshotPage }, clock, visibility,
    newIntentId: () => `i${++intent}`, hashScope: () => HASH,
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
  const setTarget = (t: SnapshotTarget | null) => c.setTarget(t);
  return { c, startSnapshot, getSnapshotPage, advance, setVisible, run, timers, vcbs, setTarget };
}

function doneElements(c: SnapshotController): string[] {
  const v = c.getState();
  if (v.kind !== "DONE") throw new Error(`expected DONE, got ${v.kind}`);
  return v.elements.map((e) => e.uniqueId);
}

describe("SnapshotController", () => {
  it("sends the picked context verbatim with the default scope hash", async () => {
    const hash = await snapshotScopeHash({ kind: "SELECTED_ELEMENTS", elementRefs: [], includeLinks: false, fields: RUN.fields });
    const startSnapshot = vi.fn<SnapshotApi["startSnapshot"]>(async () => okStart({ scopeHash: hash }));
    const getSnapshotPage = vi.fn<SnapshotApi["getSnapshotPage"]>(async () => okPage());
    const c = new SnapshotController({
      api: { startSnapshot, getSnapshotPage },
      clock: { setTimeout: () => 0, clearTimeout: () => undefined },
      visibility: { isVisible: () => true, subscribe: () => () => undefined },
      newIntentId: () => "i1",
    });
    c.setTarget({ projectId: P, context: ctx });
    const reading = new Promise<void>((resolve) => {
      const unsubscribe = c.subscribe(() => {
        if (c.getState().kind === "READING") {
          unsubscribe();
          resolve();
        }
      });
    });
    c.run(RUN);
    await reading;
    expect(startSnapshot).toHaveBeenCalledTimes(1);
    const [req, opts] = startSnapshot.mock.calls[0]!;
    expect(req.path).toEqual({ projectId: P });
    // The renderer may not set Idempotency-Key; main derives it from intentId.
    expect(req.header).toEqual({});
    expect(opts).toEqual({ intentId: "i1" });
    expect(req.body.expectedContext).toEqual(ctx);
    expect(req.body.scope).toEqual({ kind: "SELECTED_ELEMENTS", elementRefs: [], includeLinks: false, scopeHash: hash });
    expect(req.body.fields).toEqual(RUN.fields);
    expect(c.getState()).toEqual({ kind: "READING", read: 0, expected: 100 });
    c.dispose();
  });

  it("rejects empty fields before sending a start request", async () => {
    const s = setup();
    s.c.run({ ...RUN, fields: [] });
    await flush();
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "INVALID" });
    expect(s.startSnapshot).not.toHaveBeenCalled();
    expect(s.timers.size).toBe(0);
  });

  it("polls 500 ms after each reply, not before", async () => {
    const s = setup();
    s.getSnapshotPage.mockResolvedValueOnce(okPage({ nextCursor: "c2", coverage: cov(10) }));
    await s.run();
    await s.advance(POLL - 1);
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
    await s.advance(1);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
    expect(s.getSnapshotPage.mock.calls[0]![0]).toEqual({ path: { projectId: P, snapshotId: "snap1" }, query: { cursor: "c1" } });
    await s.advance(POLL - 1);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
    await s.advance(1);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(2);
    expect(s.getSnapshotPage.mock.calls[1]![0].query?.cursor).toBe("c2");
  });

  it("waits for an in-flight reply before starting the next 500 ms interval", async () => {
    const s = setup();
    let resolve!: (v: PageResponse) => void;
    s.getSnapshotPage.mockReturnValueOnce(new Promise<PageResponse>((r) => { resolve = r; }));
    await s.run();
    await s.advance(POLL);
    await s.setVisible(false);
    await s.setVisible(true);
    await s.advance(2000);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
    expect(s.timers.size).toBe(0);
    resolve(okPage({ nextCursor: "c2" }));
    await flush();
    await s.advance(POLL - 1);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
    await s.advance(1);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(2);
    expect(s.getSnapshotPage.mock.calls[1]![0].query?.cursor).toBe("c2");
  });

  it("does not schedule while hidden and polls 500 ms after becoming visible", async () => {
    const s = setup();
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
    const s = setup();
    s.startSnapshot.mockResolvedValueOnce(okStart({ elements: els(2) }));
    s.getSnapshotPage.mockResolvedValueOnce(okPage({ state: "COMPLETE", nextCursor: null, elements: els(2, 2), coverage: cov(4, 4) }));
    await s.run(); await s.advance(POLL);
    expect(doneElements(s.c)).toEqual(["u0", "u1", "u2", "u3"]);
    expect(s.c.getState()).toMatchObject({ state: "COMPLETE", epochStart: 3, epochEnd: 3, coverage: cov(4, 4) });
    await s.advance(5000);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
    expect(s.timers.size).toBe(0);
  });

  it("first reply already terminal gives DONE with no poll", async () => {
    const s = setup();
    s.startSnapshot.mockResolvedValueOnce(okStart({ state: "COMPLETE", nextCursor: null, elements: els(1) }));
    await s.run(); await s.advance(5000);
    expect(s.c.getState().kind).toBe("DONE");
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
  });

  it.each(["COMPLETE", "PARTIAL"] as const)("%s snapshot of 450 elements over 3 pages is fetched without delay", async (state) => {
    const s = setup();
    const coverage = state === "PARTIAL" ? { expected: 450, read: 400, unsupported: 0, failed: 50 } : cov(450, 450);
    s.startSnapshot.mockResolvedValueOnce(okStart({ state, nextCursor: "c1", elements: els(200), coverage }));
    s.getSnapshotPage
      .mockResolvedValueOnce(okPage({ state, nextCursor: "c2", elements: els(200, 200), coverage }))
      .mockResolvedValueOnce(okPage({ state, nextCursor: null, elements: els(50, 400), coverage }));
    await s.run();
    // No clock advance: every remaining page is fetched immediately.
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(2);
    expect(s.getSnapshotPage.mock.calls.map((c) => c[0].query?.cursor)).toEqual(["c1", "c2"]);
    expect(s.c.getState()).toMatchObject({ kind: "DONE", state, coverage });
    expect(doneElements(s.c)).toEqual(els(450).map((e) => e.uniqueId));
    expect(s.timers.size).toBe(0);
  });

  it("a READING page followed by terminal pages with cursors waits only after READING", async () => {
    const s = setup();
    s.getSnapshotPage
      .mockResolvedValueOnce(okPage({ state: "COMPLETE", nextCursor: "c2", elements: els(1) }))
      .mockResolvedValueOnce(okPage({ state: "COMPLETE", nextCursor: null, elements: els(1, 1) }));
    await s.run();
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
    await s.advance(POLL);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(2);
    expect(doneElements(s.c)).toEqual(["u0", "u1"]);
  });

  it("does not fetch terminal pages while hidden", async () => {
    const s = setup();
    s.startSnapshot.mockResolvedValueOnce(okStart({ state: "COMPLETE", nextCursor: "c1", elements: els(1) }));
    await s.setVisible(false);
    await s.run(); await s.advance(10_000);
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
    await s.setVisible(true);
    await s.advance(POLL);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
  });

  it("passes PARTIAL through", async () => {
    const s = setup();
    const coverage = { expected: 5, read: 3, unsupported: 0, failed: 2 };
    s.startSnapshot.mockResolvedValueOnce(okStart({ state: "PARTIAL", nextCursor: null, coverage }));
    await s.run();
    expect(s.c.getState()).toMatchObject({ kind: "DONE", state: "PARTIAL", coverage });
  });

  it.each(["STALE", "FAILED"] as const)("%s page holds no elements and ends at once", async (state) => {
    const s = setup();
    s.startSnapshot.mockResolvedValueOnce(okStart({ elements: els(2) }));
    s.getSnapshotPage.mockResolvedValueOnce(okPage({ state, nextCursor: "c9", elements: els(1, 2), epochEnd: 4 }));
    await s.run(); await s.advance(POLL);
    expect(s.c.getState()).toMatchObject({ kind: "DONE", state, elements: [], epochEnd: 4 });
    await s.advance(5000);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(1);
  });

  it("accepts 10 000 elements over pages and rejects one more", async () => {
    const s = setup();
    s.startSnapshot.mockResolvedValueOnce(okStart({ elements: els(5000) }));
    s.getSnapshotPage.mockResolvedValueOnce(okPage({ elements: els(5000, 5000), state: "COMPLETE", nextCursor: null }));
    await s.run(); await s.advance(POLL);
    expect(doneElements(s.c)).toHaveLength(10_000);

    const t = setup();
    t.startSnapshot.mockResolvedValueOnce(okStart({ elements: els(5000) }));
    t.getSnapshotPage.mockResolvedValueOnce(okPage({ elements: els(5001, 5000), nextCursor: "c2" }));
    await t.run(); await t.advance(POLL);
    expect(t.c.getState()).toEqual({ kind: "ERROR", errorKind: "INVALID" });
    await t.advance(5000);
    expect(t.getSnapshotPage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["null cursor while READING", { nextCursor: null }],
    ["changed snapshotId", { snapshotId: "other" }],
    ["changed scopeHash", { scopeHash: "zz" }],
  ] as const)("%s is INVALID", async (_name, over) => {
    const s = setup();
    s.getSnapshotPage.mockResolvedValueOnce(okPage(over));
    await s.run(); await s.advance(POLL);
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "INVALID" });
  });

  it.each<[string, SnapshotTarget | null]>([
    ["null", null],
    ["another project", { projectId: "other", context: ctx }],
    ["another context", { projectId: P, context: { ...ctx, epoch: 4 } }],
  ])("drops a late reply after setTarget(%s)", async (_name, next) => {
    const s = setup();
    let resolve!: (v: StartResponse) => void;
    s.startSnapshot.mockReturnValueOnce(new Promise<StartResponse>((r) => { resolve = r; }));
    s.c.run(RUN); await flush();
    expect(s.c.getState().kind).toBe("STARTING");
    s.setTarget(next);
    expect(s.c.getState().kind).toBe("IDLE");
    resolve(okStart({ state: "COMPLETE", nextCursor: null }));
    await flush(); await s.advance(5000);
    expect(s.c.getState().kind).toBe("IDLE");
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
  });

  it("setTarget cancels the poll timer", async () => {
    const s = setup(); await s.run();
    s.setTarget({ projectId: "other", context: ctx });
    await s.advance(5000);
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
  });

  it("drops an old poll reply while a new target's run is reading", async () => {
    const s = setup();
    let resolve!: (v: PageResponse) => void;
    s.getSnapshotPage.mockReturnValueOnce(new Promise<PageResponse>((r) => { resolve = r; }));
    await s.run();
    await s.advance(POLL);
    s.setTarget({ projectId: P, context: { ...ctx, epoch: 4 } });
    s.startSnapshot.mockResolvedValueOnce(okStart({ snapshotId: "snap2", nextCursor: "new-cursor", coverage: cov(7) }));
    await s.run();
    resolve(okPage({ state: "COMPLETE", nextCursor: null, elements: els(1) }));
    await flush();
    expect(s.c.getState()).toEqual({ kind: "READING", read: 7, expected: 100 });
    s.getSnapshotPage.mockResolvedValueOnce(okPage({ snapshotId: "snap2", state: "COMPLETE", nextCursor: null, elements: els(1, 1) }));
    await s.advance(POLL);
    expect(s.getSnapshotPage.mock.calls[1]![0]).toEqual({ path: { projectId: P, snapshotId: "snap2" }, query: { cursor: "new-cursor" } });
    expect(doneElements(s.c)).toEqual(["u1"]);
  });

  it("ignores a second run while reading", async () => {
    const s = setup(); await s.run();
    s.c.run(RUN); await flush();
    expect(s.c.isRunning()).toBe(true);
    expect(s.startSnapshot).toHaveBeenCalledTimes(1);
  });

  it("retries a transport failure with the identical intentId and body", async () => {
    const s = setup();
    s.startSnapshot.mockResolvedValueOnce(fail(503, "AGENT_UNAVAILABLE"));
    await s.run();
    expect(s.startSnapshot).toHaveBeenCalledTimes(2);
    expect(s.startSnapshot.mock.calls[1]).toEqual(s.startSnapshot.mock.calls[0]);
    expect(s.startSnapshot.mock.calls[1]![0].header).toEqual({});
    expect(s.c.getState().kind).toBe("READING");
  });

  it("a second transport failure on start gives AGENT_UNAVAILABLE", async () => {
    const s = setup();
    s.startSnapshot.mockResolvedValue(fail(503, "AGENT_UNAVAILABLE"));
    await s.run();
    expect(s.startSnapshot).toHaveBeenCalledTimes(2);
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "AGENT_UNAVAILABLE" });
  });

  it("a verdict is not retried and the next run takes a new id", async () => {
    const s = setup();
    s.startSnapshot.mockResolvedValueOnce(fail(409, "REVIT_BUSY"));
    await s.run();
    expect(s.startSnapshot).toHaveBeenCalledTimes(1);
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "REVIT_BUSY" });
    await s.run();
    expect(s.startSnapshot.mock.calls[1]![1]).toEqual({ intentId: "i2" });
  });

  it("two successful runs use different ids", async () => {
    const s = setup();
    s.startSnapshot.mockResolvedValue(okStart({ state: "COMPLETE", nextCursor: null }));
    await s.run(); await s.run();
    expect(s.startSnapshot.mock.calls.map((c) => c[1]?.intentId)).toEqual(["i1", "i2"]);
  });

  it("SNAPSHOT_STALE on page 3 discards all elements", async () => {
    const s = setup();
    s.startSnapshot.mockResolvedValueOnce(okStart({ elements: els(2) }));
    s.getSnapshotPage
      .mockResolvedValueOnce(okPage({ elements: els(2, 2), nextCursor: "c2" }))
      .mockResolvedValueOnce(fail(409, "SNAPSHOT_STALE"));
    await s.run(); await s.advance(POLL); await s.advance(POLL);
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: "SNAPSHOT_STALE" });
    await s.advance(5000);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(2);
  });

  it("retries a poll transport failure once on the same cursor, then gives AGENT_UNAVAILABLE", async () => {
    const s = setup();
    s.getSnapshotPage.mockResolvedValue(fail(503, "AGENT_UNAVAILABLE"));
    await s.run(); await s.advance(POLL);
    expect(s.c.getState().kind).toBe("READING");
    await s.advance(POLL);
    expect(s.getSnapshotPage).toHaveBeenCalledTimes(2);
    expect(s.getSnapshotPage.mock.calls[1]![0].query?.cursor).toBe("c1");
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
    const s = setup();
    s.startSnapshot.mockResolvedValueOnce(fail(status, code));
    await s.run();
    expect(s.c.getState()).toEqual({ kind: "ERROR", errorKind: kind });
  });

  it("dispose clears timers and makes no later call", async () => {
    const s = setup(); await s.run();
    s.c.dispose();
    expect(s.timers.size).toBe(0);
    await s.advance(5000);
    expect(s.getSnapshotPage).not.toHaveBeenCalled();
    expect(s.vcbs.size).toBe(0);
  });
});

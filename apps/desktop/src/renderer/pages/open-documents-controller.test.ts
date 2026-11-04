import { describe, expect, it, vi } from "vitest";
import { OpenDocumentsController, OPEN_DOCUMENTS_POLL_INTERVAL_MS } from "./open-documents-controller.js";
import { openDocumentsMessages as M } from "./open-documents-messages.js";
import { revitConnectionMessages as F71 } from "./revit-connection-messages.js";

const P = "11111111-1111-4111-8111-111111111111";
const err = (statusCode: number, code: string) => ({ statusCode, error: { code, message: "x" } });
const doc = (key: string, over: Record<string, unknown> = {}) => ({
  sessionId: "s", revitMajor: 2025, documentKey: key, identityKind: "CLOUD", displayName: "A", epoch: 1, active: true, ...over,
});
const list = (items: unknown[], deviceId = "dev-1") => ({ result: { deviceId, items } });
const models = (keys: string[], nextCursor: string | null = null, kind = "CLOUD") => ({
  result: { nextCursor, items: keys.map((k) => ({ id: "m" + k, projectId: P, documentKey: k, identityKind: kind, displayName: "A", state: "MATCHED", revision: 1 })) },
});
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const deferred = () => { let resolve!: (v: unknown) => void; const promise = new Promise((r) => (resolve = r)); return { promise, resolve }; };

function setup() {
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
  const listOpenDocuments = vi.fn(async (..._a: unknown[]): Promise<unknown> => list([doc("k1")]));
  const listModels = vi.fn(async (..._a: unknown[]): Promise<unknown> => models([]));
  const bindModel = vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ result: {} }));
  let intent = 0;
  const c = new OpenDocumentsController({
    api: { local: { listOpenDocuments }, shared: { listModels, bindModel } } as never,
    projectId: P, clock, visibility, newIntentId: () => `i${++intent}`,
  });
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
  return { c, listOpenDocuments, listModels, bindModel, advance, setVisible, vcbs };
}
const start = async (s: ReturnType<typeof setup>) => { s.c.start(); await flush(); };

describe("OpenDocumentsController polling", () => {
  it("loads on start, then every 15 s", async () => {
    const s = setup(); await start(s);
    expect(s.listOpenDocuments).toHaveBeenCalledTimes(1);
    expect(s.c.getState().rows).toHaveLength(1);
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    expect(s.listOpenDocuments).toHaveBeenCalledTimes(2);
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    expect(s.listOpenDocuments).toHaveBeenCalledTimes(3);
  });
  it("pauses while hidden and reloads once on visible", async () => {
    const s = setup(); await start(s);
    await s.setVisible(false);
    await s.advance(60_000);
    expect(s.listOpenDocuments).toHaveBeenCalledTimes(1);
    await s.setVisible(true);
    expect(s.listOpenDocuments).toHaveBeenCalledTimes(2);
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    expect(s.listOpenDocuments).toHaveBeenCalledTimes(3);
  });
  it("makes no calls after dispose and unsubscribes", async () => {
    const s = setup(); await start(s);
    s.c.dispose();
    expect(s.vcbs.size).toBe(0);
    await s.advance(60_000);
    expect(s.listOpenDocuments).toHaveBeenCalledTimes(1);
  });
  it("drops a reply arriving after dispose", async () => {
    const s = setup(); const d = deferred();
    s.listOpenDocuments.mockImplementationOnce(() => d.promise);
    const fn = vi.fn(); s.c.subscribe(fn); s.c.start(); await flush(); fn.mockClear();
    s.c.dispose(); d.resolve(list([doc("k1")])); await flush();
    expect(s.c.getState().rows).toHaveLength(0);
    expect(s.listModels).not.toHaveBeenCalled();
  });
  it("drops an older reply that arrives after a newer one", async () => {
    const s = setup(); const d1 = deferred();
    s.listOpenDocuments.mockImplementationOnce(() => d1.promise);
    s.c.start(); await flush();
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS); // second poll resolves with k1
    expect(s.c.getState().rows).toHaveLength(1);
    d1.resolve(list([doc("old1"), doc("old2")])); await flush();
    expect(s.c.getState().rows).toHaveLength(1);
  });
});

describe("OpenDocumentsController join", () => {
  it("matches on (identityKind, documentKey), not displayName", async () => {
    const s = setup();
    s.listOpenDocuments.mockResolvedValue(list([doc("k1"), doc("k2"), doc("k1", { identityKind: "CENTRAL" })]));
    s.listModels.mockResolvedValue(models(["k1"]));
    await start(s);
    expect(s.c.getState().rows.map((r) => r.status)).toEqual(["BOUND", "UNBOUND", "UNBOUND"]);
  });
  it("pages bindings with limit 100 following nextCursor and caps at 10 pages", async () => {
    const s = setup();
    s.listModels.mockImplementation(async () => models([], "c"));
    await start(s);
    expect(s.listModels).toHaveBeenCalledTimes(10);
    expect(s.listModels.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { limit: 100 } });
    expect(s.listModels.mock.calls[1]![0]).toEqual({ path: { projectId: P }, query: { limit: 100, cursor: "c" } });
    expect(s.c.getState().rows[0]!.status).toBe("UNBOUND");
  });
  it("follows the cursor until the last page", async () => {
    const s = setup();
    s.listModels.mockResolvedValueOnce(models([], "c")).mockResolvedValueOnce(models(["k1"]));
    await start(s);
    expect(s.c.getState().rows[0]!.status).toBe("BOUND");
  });
  it("SESSION_ONLY rows cannot be bound", async () => {
    const s = setup();
    s.listOpenDocuments.mockResolvedValue(list([doc("k1", { identityKind: "SESSION_ONLY" })]));
    await start(s);
    const row = s.c.getState().rows[0]!;
    expect(row.status).toBe("SESSION_ONLY");
    await s.c.bind(row.rowId);
    expect(s.bindModel).not.toHaveBeenCalled();
  });
  it("never exposes the documentKey", async () => {
    const s = setup();
    s.listOpenDocuments.mockResolvedValue(list([doc("SENTINEL-KEY-123")]));
    await start(s);
    expect(JSON.stringify(s.c.getState())).not.toContain("SENTINEL-KEY-123");
    s.bindModel.mockResolvedValue(err(409, "MODEL_BOUND_ELSEWHERE"));
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    expect(JSON.stringify(s.c.getState())).not.toContain("SENTINEL-KEY-123");
  });
});

describe("OpenDocumentsController bind", () => {
  it("sends the right body, reuses the intent on retry, new one after success, refreshes", async () => {
    const s = setup();
    await start(s);
    const id = s.c.getState().rows[0]!.rowId;
    s.bindModel.mockResolvedValueOnce(err(500, "X"));
    await s.c.bind(id);
    expect(s.bindModel.mock.calls[0]![0]).toEqual({
      path: { projectId: P },
      body: { documentKey: "k1", identityKind: "CLOUD", deviceSessionId: "dev-1", displayName: "A" },
    });
    expect(s.bindModel.mock.calls[0]![1]).toEqual({ intentId: "i1" });
    expect(s.c.getState().rows[0]!.bindError).toBe(M.bindFailed);
    const before = s.listModels.mock.calls.length;
    s.listModels.mockResolvedValue(models(["k1"]));
    await s.c.bind(id);
    expect(s.bindModel.mock.calls[1]![1]).toEqual({ intentId: "i1" });
    expect(s.listModels.mock.calls.length).toBeGreaterThan(before);
    expect(s.c.getState().rows[0]).toMatchObject({ status: "BOUND", binding: false });
    expect(s.c.getState().rows[0]!.bindError).toBeUndefined();
  });
  it("uses a new intent for a later bind of the same key after success", async () => {
    const s = setup(); await start(s);
    const id = s.c.getState().rows[0]!.rowId;
    await s.c.bind(id); // success, bindings refresh still says unbound
    await s.c.bind(id);
    expect(s.bindModel.mock.calls.map((c) => (c[1] as { intentId: string }).intentId)).toEqual(["i1", "i2"]);
  });
  it("ignores a second bind while in flight", async () => {
    const s = setup(); await start(s);
    const d = deferred(); s.bindModel.mockImplementationOnce(() => d.promise);
    const id = s.c.getState().rows[0]!.rowId;
    const p = s.c.bind(id); await flush();
    expect(s.c.getState().rows[0]!.binding).toBe(true);
    await s.c.bind(id);
    expect(s.bindModel).toHaveBeenCalledTimes(1);
    d.resolve({ result: {} }); await p;
    expect(s.c.getState().rows[0]!.binding).toBe(false);
  });
  it("stays in flight until the bindings refresh after success, ignoring clicks in between", async () => {
    const s = setup(); await start(s);
    const id = s.c.getState().rows[0]!.rowId;
    const refresh = deferred();
    s.listModels.mockImplementationOnce(() => refresh.promise);
    const p = s.c.bind(id); await flush();
    expect(s.c.getState().rows[0]).toMatchObject({ status: "UNBOUND", binding: true });
    await s.c.bind(id);
    expect(s.bindModel).toHaveBeenCalledTimes(1);
    refresh.resolve(models(["k1"])); await p;
    expect(s.c.getState().rows[0]).toMatchObject({ status: "BOUND", binding: false });
  });
  it("waits for a poll that supersedes the post-bind refresh", async () => {
    const s = setup(); await start(s);
    const id = s.c.getState().rows[0]!.rowId;
    const refresh = deferred();
    const poll = deferred();
    s.listModels.mockImplementationOnce(() => refresh.promise).mockImplementationOnce(() => poll.promise);
    const binding = s.c.bind(id); await flush();
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    refresh.resolve(models(["k1"])); await flush();
    expect(s.c.getState().rows[0]!.binding).toBe(true);
    await s.c.bind(id);
    expect(s.bindModel).toHaveBeenCalledTimes(1);
    poll.resolve(models(["k1"])); await binding; await flush();
    expect(s.c.getState().rows[0]).toMatchObject({ status: "BOUND", binding: false });
  });
  it("does not let an older binding scan erase a newer refresh failure", async () => {
    const s = setup(); await start(s);
    const poll = deferred();
    s.listModels.mockImplementationOnce(() => poll.promise);
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    s.listModels.mockResolvedValueOnce(err(503, "UNAVAILABLE"));
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    poll.resolve(models([])); await flush();
    expect(s.c.getState().error).toBe(M.loadFailed);
  });
  it("reports a failed post-bind refresh at section level", async () => {
    const s = setup(); await start(s);
    s.listModels.mockResolvedValueOnce(err(503, "UNAVAILABLE"));
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    expect(s.c.getState().error).toBe(M.loadFailed);
    expect(s.c.getState().rows[0]!.binding).toBe(false);
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    expect(s.c.getState().error).toBeNull();
  });
  it.each(["documents", "bindings"])("keeps the retry intent across a failed %s read", async (source) => {
    const s = setup(); await start(s);
    s.bindModel.mockResolvedValueOnce(err(500, "X"));
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    if (source === "documents") s.listOpenDocuments.mockResolvedValueOnce(err(503, "AGENT_UNAVAILABLE"));
    else s.listModels.mockResolvedValueOnce(err(503, "UNAVAILABLE"));
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    expect(s.bindModel.mock.calls.map((c) => c[1])).toEqual([{ intentId: "i1" }, { intentId: "i1" }]);
  });
  it("keeps the original payload with the retry intent when polled metadata changes", async () => {
    const s = setup(); await start(s);
    s.bindModel.mockResolvedValueOnce(err(500, "X"));
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    s.listOpenDocuments.mockResolvedValue(list([doc("k1", { displayName: "Renamed" })], "dev-2"));
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    expect(s.bindModel.mock.calls[1]).toEqual(s.bindModel.mock.calls[0]);
  });
  it("ignores bind for BOUND rows and unknown rowIds", async () => {
    const s = setup(); s.listModels.mockResolvedValue(models(["k1"])); await start(s);
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    await s.c.bind("nope");
    expect(s.bindModel).not.toHaveBeenCalled();
  });
  it.each([
    [409, "MODEL_BOUND_ELSEWHERE", "Model này đã gắn với dự án khác."],
    [403, "FORBIDDEN", "Bạn không có quyền quản lý dự án."],
    [422, "DEVICE_SESSION_INVALID", "Thiết bị chưa đăng ký hoặc đã hết hạn."],
  ])("maps bind %i %s", async (status, code, message) => {
    const s = setup(); await start(s);
    s.bindModel.mockResolvedValue(err(status, code));
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    expect(s.c.getState().rows[0]!.bindError).toBe(message);
  });
  it("treats MODEL_ALREADY_BOUND as success and refreshes", async () => {
    const s = setup(); await start(s);
    s.bindModel.mockResolvedValue(err(409, "MODEL_ALREADY_BOUND"));
    s.listModels.mockResolvedValue(models(["k1"]));
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    expect(s.c.getState().rows[0]).toMatchObject({ status: "BOUND" });
    expect(s.c.getState().rows[0]!.bindError).toBeUndefined();
  });
  it("drops the intent when the row disappears", async () => {
    const s = setup(); await start(s);
    s.bindModel.mockResolvedValueOnce(err(500, "X"));
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    s.listOpenDocuments.mockResolvedValueOnce(list([]));
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    await s.c.bind(s.c.getState().rows[0]!.rowId);
    expect((s.bindModel.mock.calls[1]![1] as { intentId: string }).intentId).toBe("i2");
  });
});

describe("OpenDocumentsController load errors", () => {
  it.each([
    [409, "DEVICE_NOT_ENROLLED", F71.deviceNotEnrolled],
    [503, "AGENT_UNAVAILABLE", F71.agentUnavailable],
    [400, "INVALID", F71.invalid],
    [500, "X", M.loadFailed],
  ])("maps list %i %s", async (status, code, message) => {
    const s = setup(); s.listOpenDocuments.mockResolvedValue(err(status, code));
    await start(s);
    expect(s.c.getState().error).toBe(message);
    expect(s.c.getState().rows).toEqual([]);
  });
  it("reports a binding load failure at section level", async () => {
    const s = setup(); s.listModels.mockResolvedValue(err(500, "X"));
    await start(s);
    expect(s.c.getState().error).toBe(M.loadFailed);
  });
  it("recovers on the next poll", async () => {
    const s = setup(); s.listOpenDocuments.mockResolvedValueOnce(err(503, "AGENT_UNAVAILABLE"));
    await start(s);
    await s.advance(OPEN_DOCUMENTS_POLL_INTERVAL_MS);
    expect(s.c.getState().error).toBeNull();
    expect(s.c.getState().rows).toHaveLength(1);
  });
});

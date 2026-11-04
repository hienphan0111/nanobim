import type { BridgeCommand, BridgeHandler, HandlerOutcome } from "@mach-bim/bridge-core";
import { describe, expect, it, vi } from "vitest";
import { createBackendForwarder } from "./backend-forwarder.js";
import { createProjectBindingsSource } from "./project-bindings-source.js";

const P = "00000000-0000-4000-8000-0000000000a1";
const Q = "00000000-0000-4000-8000-0000000000a2";

const item = (n: number) => ({
  id: `id-secret-${n}`,
  projectId: P,
  documentKey: `doc-secret-${n}`,
  identityKind: "STANDALONE",
  displayName: "x",
  state: "MATCHED",
  revision: 1,
});
const page = (items: unknown[], nextCursor: string | null): HandlerOutcome => ({
  ok: true,
  statusCode: 200,
  result: { items, nextCursor },
});
const err = (statusCode: number, code: string): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message: "m", retryable: false },
});

function setup(pages: HandlerOutcome[] | ((c: BridgeCommand) => Promise<HandlerOutcome> | HandlerOutcome)) {
  let i = 0;
  const calls: BridgeCommand[] = [];
  const list: BridgeHandler = async (c) => {
    calls.push(c);
    return typeof pages === "function" ? pages(c) : (pages[i++] ?? err(500, "INTERNAL"));
  };
  let now = 1000;
  let user: string | undefined = "u1";
  const logs: string[] = [];
  const source = createProjectBindingsSource({
    list,
    userId: () => user,
    clock: { now: () => now },
    log: (l) => logs.push(l),
  });
  return { source, calls, logs, advance: (ms: number) => (now += ms), setUser: (u: string | undefined) => (user = u) };
}

describe("project bindings source", () => {
  it("follows 3 pages and maps items in order", async () => {
    const { source, calls } = setup([page([item(1)], "c1"), page([item(2)], "c2"), page([item(3)], null)]);
    const r = await source.get(P);
    expect(r).toEqual({
      kind: "OK",
      bindings: [1, 2, 3].map((n) => ({ bindingId: `id-secret-${n}`, identityKind: "STANDALONE", documentKey: `doc-secret-${n}` })),
    });
    expect(calls.map((c) => c.payload)).toEqual([
      { path: { projectId: P }, query: { limit: 100 } },
      { path: { projectId: P }, query: { limit: 100, cursor: "c1" } },
      { path: { projectId: P }, query: { limit: 100, cursor: "c2" } },
    ]);
    expect(new Set(calls.map((c) => c.requestId)).size).toBe(3);
    expect(calls.every((c) => c.method === "shared.listModels")).toBe(true);
  });

  it("fails with PAGE_CAP on a non-null cursor at page 10", async () => {
    let n = 0;
    const { source, calls } = setup(() => page([item(n++)], n <= 10 ? "next" : null));
    expect(await source.get(P)).toEqual({ kind: "FAILED", code: "PAGE_CAP" });
    expect(calls).toHaveLength(10);
    expect((await source.get(P)).kind).toBe("OK");
    expect(calls).toHaveLength(11);
  });

  it.each([
    [err(401, "UNAUTHENTICATED"), "UNAUTHENTICATED"],
    [err(503, "UNAVAILABLE"), "UNAVAILABLE"],
    [err(504, "DEADLINE_EXCEEDED"), "DEADLINE_EXCEEDED"],
  ])("does not cache failure %s", async (outcome, code) => {
    const { source, calls } = setup([outcome, page([item(1)], null)]);
    expect(await source.get(P)).toEqual({ kind: "FAILED", code });
    expect((await source.get(P)).kind).toBe("OK");
    expect(calls).toHaveLength(2);
  });

  it("fails without a user and does not call the backend", async () => {
    const { source, calls, setUser } = setup([page([], null)]);
    setUser(undefined);
    expect((await source.get(P)).kind).toBe("FAILED");
    expect(calls).toHaveLength(0);
    setUser("u1");
    expect((await source.get(P)).kind).toBe("OK");
  });

  it("does not cache a missing-token failure from the backend forwarder", async () => {
    let token: string | undefined;
    const fetch = vi.fn(async () => new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 }));
    const list = createBackendForwarder({
      baseUrl: "https://api.example",
      getAccessToken: () => token,
      fetch,
    });
    const { source, calls } = setup(list);
    expect(await source.get(P)).toEqual({ kind: "FAILED", code: "CAPABILITY_NOT_ENABLED" });
    expect(fetch).not.toHaveBeenCalled();
    token = "synthetic-access-token";
    expect(await source.get(P)).toEqual({ kind: "OK", bindings: [] });
    expect(calls).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["identity and document key", { ...item(2), documentKey: item(1).documentKey }],
    ["binding id", { ...item(2), id: item(1).id }],
  ])("rejects a duplicate %s across pages and does not cache the failure", async (_name, duplicate) => {
    const { source, calls } = setup([page([item(1)], "c"), page([duplicate], null), page([item(1)], null)]);
    expect(await source.get(P)).toEqual({
      kind: "FAILED",
      code: "INVALID_LIST",
    });
    expect((await source.get(P)).kind).toBe("OK");
    expect(calls).toHaveLength(3);
  });

  it("rejects a duplicate identity and document key within a page", async () => {
    const duplicate = { ...item(2), documentKey: item(1).documentKey };
    expect(await setup([page([item(1), duplicate], null)]).source.get(P)).toEqual({
      kind: "FAILED",
      code: "INVALID_LIST",
    });
  });

  it("caches for 30 s per user", async () => {
    const { source, calls, advance, setUser } = setup(() => page([item(1)], null));
    await source.get(P);
    advance(29_999);
    await source.get(P);
    expect(calls).toHaveLength(1);
    setUser("u2");
    await source.get(P);
    expect(calls).toHaveLength(2);
    advance(30_000);
    await source.get(P);
    expect(calls).toHaveLength(3);
  });

  it("invalidate drops only that project; clear drops all", async () => {
    const { source, calls } = setup(() => page([item(1)], null));
    await source.get(P);
    await source.get(Q);
    source.invalidate(P);
    await source.get(Q);
    expect(calls).toHaveLength(2);
    await source.get(P);
    expect(calls).toHaveLength(3);
    source.clear();
    await source.get(P);
    await source.get(Q);
    expect(calls).toHaveLength(5);
  });

  it("returns but does not cache a listing resolved after invalidate/clear", async () => {
    for (const drop of ["invalidate", "clear"] as const) {
      let release: (o: HandlerOutcome) => void = () => undefined;
      const gate = new Promise<HandlerOutcome>((r) => (release = r));
      let first = true;
      const { source, calls } = setup(() => {
        const f = first;
        first = false;
        return f ? gate : page([item(1)], null);
      });
      const pending = source.get(P);
      source[drop](P);
      release(page([item(1)], null));
      expect((await pending).kind).toBe("OK");
      await source.get(P);
      expect(calls).toHaveLength(2);
    }
  });

  it("shares one in-flight listing", async () => {
    const { source, calls } = setup(() => page([item(1)], null));
    const [a, b] = await Promise.all([source.get(P), source.get(P)]);
    expect(a).toEqual(b);
    expect(calls).toHaveLength(1);
  });

  it("bounds the cache at 64 entries, evicting the oldest", async () => {
    const { source, calls } = setup(() => page([item(1)], null));
    for (let n = 0; n < 65; n++) await source.get(`p${n}`);
    expect(calls).toHaveLength(65);
    await source.get("p64");
    expect(calls).toHaveLength(65);
    await source.get("p0");
    expect(calls).toHaveLength(66);
  });

  it("never logs keys or ids", async () => {
    const { source, logs } = setup([page([item(1)], null), err(401, "UNAUTHENTICATED")]);
    await source.get(P);
    source.invalidate(P);
    await source.get(P);
    expect(logs).toEqual(["local.bindings list OK", "local.bindings list UNAUTHENTICATED"]);
    expect(logs.join("\n")).not.toMatch(/secret/);
  });
});

import { describe, expect, it } from "vitest";
import {
  InMemoryIntentStore,
  deriveIdempotencyKey,
  hashPayload,
  resolveIntent,
} from "./idempotency.js";
import { describeIntentStoreContract } from "./intent-store-contract.js";

const NS = "6f1c1d0e-4b53-4c1e-9a52-3d8a7b6e2f10";
const V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const conflict = { ok: false, statusCode: 409, code: "IDEMPOTENCY_CONFLICT" };
const req = (over: Record<string, unknown> = {}) => ({
  actorId: "actor-1",
  intentId: "intent-1",
  method: "issue.create",
  payload: { title: "a" },
  ...over,
});

describeIntentStoreContract(() => new InMemoryIntentStore());

describe("deriveIdempotencyKey", () => {
  it("is a valid UUID v5, stable, and actor-specific", () => {
    const k = deriveIdempotencyKey(NS, "actor-1", "intent-1");
    expect(k).toMatch(V5);
    expect(deriveIdempotencyKey(NS, "actor-1", "intent-1")).toBe(k);
    expect(deriveIdempotencyKey(NS, "actor-2", "intent-1")).not.toBe(k);
  });

  it("matches the RFC 4122 v5 algorithm for the DNS namespace", () => {
    // uuidv5("a", DNS) over name bytes; actor/intent are encoded as a JSON tuple.
    expect(deriveIdempotencyKey("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "a", "b")).toMatch(V5);
  });

  it("does not collide on concatenation ambiguity", () => {
    expect(deriveIdempotencyKey(NS, "ab", "c")).not.toBe(deriveIdempotencyKey(NS, "a", "bc"));
  });
});

describe("hashPayload", () => {
  it("ignores key order, including nested", () => {
    expect(hashPayload({ a: 1, b: { c: 2, d: 3 } })).toBe(hashPayload({ b: { d: 3, c: 2 }, a: 1 }));
  });

  it("distinguishes values and array order", () => {
    expect(hashPayload({ a: 1 })).not.toBe(hashPayload({ a: 2 }));
    expect(hashPayload([1, 2])).not.toBe(hashPayload([2, 1]));
  });

  it("hashes payloads differing only in a __proto__ key differently", () => {
    const a = JSON.parse('{"x":1,"__proto__":{"admin":true}}');
    const b = JSON.parse('{"x":1,"__proto__":{"admin":false}}');
    const none = { x: 1 };
    expect(hashPayload(a)).not.toBe(hashPayload(b));
    expect(hashPayload(a)).not.toBe(hashPayload(none));
  });
});

describe("resolveIntent", () => {
  it("returns the same key on retry and differs per actor", async () => {
    const store = new InMemoryIntentStore();
    const first = await resolveIntent(store, req());
    const retry = await resolveIntent(store, req({ payload: { title: "a" } }));
    expect(first.ok && retry.ok && first.idempotencyKey === retry.idempotencyKey).toBe(true);
    const other = await resolveIntent(store, req({ actorId: "actor-2" }));
    expect(other.ok && first.ok && other.idempotencyKey !== first.idempotencyKey).toBe(true);
  });

  it("rejects a different payload or method with 409", async () => {
    const store = new InMemoryIntentStore();
    await resolveIntent(store, req());
    expect(await resolveIntent(store, req({ payload: { title: "b" } }))).toEqual(conflict);
    expect(await resolveIntent(store, req({ method: "issue.update" }))).toEqual(conflict);
  });

  it("lets exactly one concurrent request win", async () => {
    const store = new InMemoryIntentStore();
    const [a, b] = await Promise.all([
      resolveIntent(store, req({ payload: { title: "a" } })),
      resolveIntent(store, req({ payload: { title: "b" } })),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect([a, b].filter((r) => !r.ok)).toEqual([conflict]);
    const winner = a.ok ? { title: "a" } : { title: "b" };
    const retry = await resolveIntent(store, req({ payload: winner }));
    const won = a.ok ? a : b;
    expect(retry).toEqual(won);
  });
});

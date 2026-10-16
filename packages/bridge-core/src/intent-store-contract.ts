import { describe, expect, it } from "vitest";
import type { IntentRecord, IntentStore } from "./idempotency.js";

const rec = (n: number): IntentRecord => ({
  idempotencyKey: `key-${n}`,
  method: "issue.create",
  payloadHash: `hash-${n}`,
});

/** Reusable contract suite: run it against every IntentStore implementation. */
export function describeIntentStoreContract(makeStore: () => IntentStore | Promise<IntentStore>): void {
  describe("IntentStore contract", () => {
    it("returns undefined for unknown scope", async () => {
      expect(await (await makeStore()).get("a")).toBeUndefined();
    });

    it("claims an absent scope and exposes it via get", async () => {
      const store = await makeStore();
      expect(await store.claim("a", rec(1))).toEqual({ claimed: true });
      expect(await store.get("a")).toEqual(rec(1));
    });

    it("returns the existing record without overwriting", async () => {
      const store = await makeStore();
      await store.claim("a", rec(1));
      expect(await store.claim("a", rec(2))).toEqual({ claimed: false, existing: rec(1) });
      expect(await store.get("a")).toEqual(rec(1));
    });

    it("keeps scopes independent", async () => {
      const store = await makeStore();
      await store.claim("a", rec(1));
      expect(await store.claim("b", rec(2))).toEqual({ claimed: true });
    });

    it("lets exactly one concurrent claim win", async () => {
      const store = await makeStore();
      const results = await Promise.all([1, 2, 3, 4].map((n) => store.claim("a", rec(n))));
      expect(results.filter((r) => r.claimed)).toHaveLength(1);
    });
  });
}

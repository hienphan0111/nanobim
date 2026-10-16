import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileIntentStore,
  IntentStoreCorruptError,
  IntentStoreLockedError,
  resolveIntent,
  type IntentRecord,
} from "./index.js";
import { describeIntentStoreContract } from "./intent-store-contract.js";

let dir: string;
let n = 0;
const opened: FileIntentStore[] = [];
const open = (path: string, now?: () => number): FileIntentStore => {
  const s = new FileIntentStore(path, now);
  opened.push(s);
  return s;
};
const rec = (i: number): IntentRecord => ({ idempotencyKey: `k${i}`, method: "m", payloadHash: `h${i}` });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "intent-store-"));
});
afterEach(async () => {
  await Promise.all(opened.splice(0).map((s) => s.close()));
  await rm(dir, { recursive: true, force: true });
});

describeIntentStoreContract(() => open(join(dir, `contract-${n++}.json`)));

describe("FileIntentStore", () => {
  it("persists across instances on the same path", async () => {
    const path = join(dir, "a.json");
    const first = open(path);
    await first.claim("s", rec(1));
    await first.close();
    expect(await open(path).get("s")).toEqual(rec(1));
  });

  it("works with resolveIntent across a reopen", async () => {
    const path = join(dir, "a.json");
    const input = { actorId: "a", intentId: "i", method: "m", payload: { x: 1 } };
    const first = open(path);
    const r1 = await resolveIntent(first, input);
    await first.close();
    const second = open(path);
    expect(await resolveIntent(second, input)).toEqual(r1);
    expect(await resolveIntent(second, { ...input, payload: { x: 2 } })).toEqual({
      ok: false,
      statusCode: 409,
      code: "IDEMPOTENCY_CONFLICT",
    });
  });

  it("rejects a second instance until close()", async () => {
    const path = join(dir, "a.json");
    const first = open(path);
    expect(() => new FileIntentStore(path)).toThrow(IntentStoreLockedError);
    await first.close();
    expect(() => open(path)).not.toThrow();
  });

  it("takes over a lock whose pid is dead", async () => {
    const path = join(dir, "a.json");
    await writeFile(`${path}.lock`, "2147483646");
    expect(() => open(path)).not.toThrow();
  });

  it("throws IntentStoreCorruptError on a corrupt file and releases the lock", async () => {
    const path = join(dir, "a.json");
    await writeFile(path, "{not json");
    expect(() => new FileIntentStore(path)).toThrow(IntentStoreCorruptError);
    await writeFile(path, JSON.stringify([["s", { createdAt: 1 }]]));
    expect(() => new FileIntentStore(path)).toThrow(IntentStoreCorruptError);
  });

  it("keeps the file path out of error messages", async () => {
    const path = join(dir, "a.json");
    open(path);
    expect(() => new FileIntentStore(path)).toThrow(expect.objectContaining({ path }));
    expect(() => new FileIntentStore(path)).not.toThrow(dir);
    await writeFile(join(dir, "b.json"), "{not json");
    expect(() => new FileIntentStore(join(dir, "b.json"))).not.toThrow(dir);
  });

  it("prunes only entries older than the threshold", async () => {
    const path = join(dir, "a.json");
    let t = 1000;
    const store = open(path, () => t);
    await store.claim("old", rec(1));
    t = 2000;
    await store.claim("new", rec(2));
    expect(await store.prune(500, 2400)).toBe(1);
    expect(await store.get("old")).toBeUndefined();
    expect(await store.get("new")).toEqual(rec(2));
    await store.close();
    expect(await open(path).get("old")).toBeUndefined();
  });

  it("keeps exactly one winner and every acknowledged record under concurrency", async () => {
    for (let trial = 0; trial < 20; trial++) {
      const store = open(join(dir, `c${trial}.json`));
      const results = await Promise.all([
        ...[1, 2, 3].map((i) => store.claim("same", rec(i))),
        ...[4, 5].map((i) => store.claim(`own${i}`, rec(i))),
      ]);
      const sameWinners = [1, 2, 3].filter((_, idx) => results[idx]?.claimed);
      expect(sameWinners).toHaveLength(1);
      expect(results.slice(3).every((r) => r.claimed)).toBe(true);
      await store.close();
      const reopened = open(join(dir, `c${trial}.json`));
      expect(await reopened.get("own4")).toEqual(rec(4));
      expect(await reopened.get("own5")).toEqual(rec(5));
      expect(await reopened.get("same")).toEqual(rec(sameWinners[0]!));
    }
  });

  it("leaves no temp files behind", async () => {
    const store = open(join(dir, "a.json"));
    await store.claim("s", rec(1));
    expect((await readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

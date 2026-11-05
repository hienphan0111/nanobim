import { describe, expect, it, vi } from "vitest";
import { load, save, SNAPSHOT_LAST_USED_KEY } from "./snapshot-last-used.js";

function mem(initial?: string) {
  const m = new Map<string, string>();
  if (initial !== undefined) m.set(SNAPSHOT_LAST_USED_KEY, initial);
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
}
const boom = () => {
  throw new Error("SecurityError");
};
const val = {
  kind: "ACTIVE_VIEW" as const,
  fields: ["builtin:ALL_MODEL_MARK"],
};

describe("snapshot-last-used", () => {
  it("round-trips per user", () => {
    const s = mem();
    save(s, "u1", val);
    save(s, "u2", { kind: "EXPLICIT_IDS", fields: ["builtin:B"] });
    expect(load(s, "u1")).toEqual(val);
    expect(load(s, "u2")).toEqual({
      kind: "EXPLICIT_IDS",
      fields: ["builtin:B"],
    });
    expect(load(s, "u3")).toBeNull();
  });
  it("round-trips user keys that match object prototype properties", () => {
    const s = mem();
    for (const key of ["__proto__", "constructor", "toString"]) {
      save(s, key, val);
    }
    save(s, "u1", val);
    for (const key of ["__proto__", "constructor", "toString", "u1"]) {
      expect(load(s, key)).toEqual(val);
    }
  });
  it("does nothing without storage or userKey", () => {
    const s = mem();
    for (const key of [undefined, null, ""]) {
      save(s, key, val);
      expect(load(s, key)).toBeNull();
    }
    expect(s.m.size).toBe(0);
    expect(load(undefined, "u1")).toBeNull();
    expect(() => save(undefined, "u1", val)).not.toThrow();
  });
  it("does not write after getItem throws", () => {
    const s = { getItem: boom, setItem: vi.fn() };
    expect(load(s, "u1")).toBeNull();
    expect(() => save(s, "u1", val)).not.toThrow();
    expect(s.setItem).not.toHaveBeenCalled();
  });
  it("tolerates setItem throwing after a successful read", () => {
    const s = { getItem: () => null, setItem: vi.fn(boom) };
    expect(() => save(s, "u1", val)).not.toThrow();
    expect(s.setItem).toHaveBeenCalledOnce();
  });
  it.each([
    "{bad",
    "[]",
    '{"v":2,"byUser":{}}',
    '{"v":1}',
    '{"v":1,"byUser":[]}',
    "null",
  ])("bad store %s -> null, save preserves the original data", (raw) => {
    const s = mem(raw);
    expect(load(s, "u1")).toBeNull();
    save(s, "u1", val);
    expect(s.m.get(SNAPSHOT_LAST_USED_KEY)).toBe(raw);
  });
  it.each([
    { kind: "NOPE", fields: ["builtin:A"] },
    { kind: "ACTIVE_VIEW", fields: ["builtin:a"] },
    { kind: "ACTIVE_VIEW", fields: [] },
    { kind: "ACTIVE_VIEW", fields: [1] },
  ])("rejects a store containing an invalid entry: %j", (entry) => {
    const raw = JSON.stringify({
      v: 1,
      byUser: { bad: entry, ok: val },
    });
    const s = mem(raw);
    expect(load(s, "bad")).toBeNull();
    expect(load(s, "ok")).toBeNull();
    save(s, "u1", val);
    expect(s.m.get(SNAPSHOT_LAST_USED_KEY)).toBe(raw);
  });
  it("keeps at most 20 users, evicting the oldest-written", () => {
    const s = mem();
    for (let i = 0; i < 20; i++) save(s, `${i}`, val);
    save(s, "0", val); // rewrite makes 0 the newest
    save(s, "new", val);
    expect(load(s, "1")).toBeNull();
    expect(load(s, "0")).toEqual(val);
    expect(load(s, "new")).toEqual(val);
    const stored = JSON.parse(s.m.get(SNAPSHOT_LAST_USED_KEY) ?? "{}") as {
      byUser: object;
    };
    expect(Object.keys(stored.byUser)).toHaveLength(20);
  });
});

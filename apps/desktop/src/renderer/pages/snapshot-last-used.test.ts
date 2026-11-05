import { describe, expect, it } from "vitest";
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
  it("does nothing without storage or userKey", () => {
    const s = mem();
    save(s, undefined, val);
    expect(s.m.size).toBe(0);
    expect(load(undefined, "u1")).toBeNull();
    expect(load(s, undefined)).toBeNull();
    expect(() => save(undefined, "u1", val)).not.toThrow();
  });
  it("tolerates throwing storage", () => {
    const s = { getItem: boom, setItem: boom };
    expect(load(s, "u1")).toBeNull();
    expect(() => save(s, "u1", val)).not.toThrow();
  });
  it.each([
    "{bad",
    "[]",
    '{"v":2,"byUser":{}}',
    '{"v":1}',
    '{"v":1,"byUser":[]}',
    "null",
  ])("bad store %s -> null, save recovers", (raw) => {
    const s = mem(raw);
    expect(load(s, "u1")).toBeNull();
    save(s, "u1", val);
    expect(load(s, "u1")).toEqual(val);
  });
  it("re-validates kind and fields on load", () => {
    const e = (kind: string, fields: unknown) => ({ kind, fields });
    const s = mem(
      JSON.stringify({
        v: 1,
        byUser: {
          a: e("NOPE", ["builtin:A"]),
          b: e("ACTIVE_VIEW", ["builtin:a"]),
          c: e("ACTIVE_VIEW", []),
          d: e("ACTIVE_VIEW", [1]),
          ok: e("ACTIVE_VIEW", ["builtin:A"]),
        },
      }),
    );
    for (const k of ["a", "b", "c", "d"]) expect(load(s, k)).toBeNull();
    expect(load(s, "ok")).toEqual({
      kind: "ACTIVE_VIEW",
      fields: ["builtin:A"],
    });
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

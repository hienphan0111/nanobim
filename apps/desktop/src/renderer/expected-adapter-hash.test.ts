import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  EXPECTED_ADAPTER_HASH_KEY,
  ExpectedAdapterHashStore,
  isAdapterBuildHash,
} from "./expected-adapter-hash.js";

const H = "a1".repeat(32);

function mem(initial?: string) {
  const m = new Map<string, string>();
  if (initial !== undefined) m.set(EXPECTED_ADAPTER_HASH_KEY, initial);
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const throwing = () => {
  throw new Error("SecurityError");
};

describe("isAdapterBuildHash", () => {
  it("accepts 64 hex after trim and lowercase", () => {
    expect(isAdapterBuildHash(H)).toBe(true);
    expect(isAdapterBuildHash(`  ${H}\r\n`)).toBe(true);
    expect(isAdapterBuildHash(H.toUpperCase())).toBe(true);
  });
  it("rejects wrong length, non-hex and empty", () => {
    expect(isAdapterBuildHash(H.slice(1))).toBe(false);
    expect(isAdapterBuildHash(H + "a")).toBe(false);
    expect(isAdapterBuildHash("g".repeat(64))).toBe(false);
    expect(isAdapterBuildHash("")).toBe(false);
    expect(isAdapterBuildHash("  ")).toBe(false);
  });
});

describe("ExpectedAdapterHashStore", () => {
  it("normalises and persists a valid draft", () => {
    const s = mem();
    const store = new ExpectedAdapterHashStore(s);
    store.setDraft(` ${H.toUpperCase()}\n`);
    expect(store.getState().hash).toBe(H);
    expect(s.m.get(EXPECTED_ADAPTER_HASH_KEY)).toBe(H);
  });

  it("loads a stored valid value and ignores an invalid one", () => {
    expect(new ExpectedAdapterHashStore(mem(H)).getState()).toEqual({ draft: H, hash: H });
    expect(new ExpectedAdapterHashStore(mem("nope")).getState()).toEqual({ draft: "", hash: null });
  });

  it("empty draft removes the key; invalid draft keeps stored value", () => {
    const s = mem(H);
    const store = new ExpectedAdapterHashStore(s);
    store.setDraft("abc");
    expect(store.getState()).toEqual({ draft: "abc", hash: null });
    expect(s.m.get(EXPECTED_ADAPTER_HASH_KEY)).toBe(H);
    store.setDraft("");
    expect(store.getState().hash).toBeNull();
    expect(s.m.has(EXPECTED_ADAPTER_HASH_KEY)).toBe(false);
  });

  it("use() sets draft and hash and persists", () => {
    const s = mem();
    const store = new ExpectedAdapterHashStore(s);
    store.use(H);
    expect(store.getState()).toEqual({ draft: H, hash: H });
    expect(s.m.get(EXPECTED_ADAPTER_HASH_KEY)).toBe(H);
  });

  it("never throws when storage throws", () => {
    const store = new ExpectedAdapterHashStore({
      getItem: throwing,
      setItem: throwing,
      removeItem: throwing,
    });
    store.setDraft(H);
    expect(store.getState().hash).toBe(H);
    store.setDraft("");
    expect(store.getState().hash).toBeNull();
  });

  it("works in memory without storage", () => {
    const store = new ExpectedAdapterHashStore();
    store.use(H);
    expect(store.getState().hash).toBe(H);
  });

  it("notifies only on change and supports unsubscribe", () => {
    const store = new ExpectedAdapterHashStore();
    const l = vi.fn();
    const off = store.subscribe(l);
    store.setDraft(H);
    store.setDraft(H);
    expect(l).toHaveBeenCalledTimes(1);
    off();
    store.setDraft("");
    expect(l).toHaveBeenCalledTimes(1);
  });

  it("module imports nothing from node:*", () => {
    const src = readFileSync(new URL("./expected-adapter-hash.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });
});

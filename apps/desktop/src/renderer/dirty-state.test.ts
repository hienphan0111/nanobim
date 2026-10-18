import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { count, markClean, markDirty } from "./dirty-state.js";

let listeners: Set<(e: { preventDefault(): void }) => void>;

beforeEach(() => {
  listeners = new Set();
  vi.stubGlobal("window", {
    addEventListener: (_: string, fn: never) => listeners.add(fn),
    removeEventListener: (_: string, fn: never) => listeners.delete(fn),
  });
});

afterEach(() => {
  markClean("a");
  markClean("b");
  vi.unstubAllGlobals();
});

describe("dirty-state", () => {
  it("registers a beforeunload guard that prevents default while dirty", () => {
    expect(listeners.size).toBe(0);
    markDirty("a");
    expect(count()).toBe(1);
    expect(listeners.size).toBe(1);
    const preventDefault = vi.fn();
    [...listeners][0]?.({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
  });

  it("counts distinct keys and registers the guard once", () => {
    markDirty("a");
    markDirty("a");
    markDirty("b");
    expect(count()).toBe(2);
    expect(listeners.size).toBe(1);
  });

  it("removes the guard when the last key is cleaned", () => {
    markDirty("a");
    markDirty("b");
    markClean("a");
    expect(listeners.size).toBe(1);
    markClean("b");
    expect(count()).toBe(0);
    expect(listeners.size).toBe(0);
  });

  it("imports no node module", () => {
    const src = readFileSync(new URL("./dirty-state.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/node:/);
  });
});

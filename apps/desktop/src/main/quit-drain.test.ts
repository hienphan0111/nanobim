import { describe, expect, it, vi } from "vitest";
import { QUIT_DRAIN_TIMEOUT_MS, createQuitDrain } from "./quit-drain.js";

function setup(running: number, abortAll: () => Promise<void>) {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const clock = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (h: unknown) => {
      (h as { cleared: boolean }).cleared = true;
    },
  };
  const drain = { running: vi.fn(() => running), abortAll: vi.fn(abortAll) };
  const quit = vi.fn();
  const onBeforeQuit = createQuitDrain({ drain: () => drain, quit, clock });
  const beforeQuit = () => {
    const event = { preventDefault: vi.fn() };
    onBeforeQuit(event);
    return event;
  };
  return { beforeQuit, drain, quit, timers };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("quit drain", () => {
  it("lets a quit without running exports proceed untouched", () => {
    const t = setup(0, async () => undefined);
    expect(t.beforeQuit().preventDefault).not.toHaveBeenCalled();
    expect(t.drain.abortAll).not.toHaveBeenCalled();
  });

  it("defers a quit with running exports until abortAll resolves, then quits once", async () => {
    let release!: () => void;
    const t = setup(1, () => new Promise<void>((r) => (release = r)));
    expect(t.beforeQuit().preventDefault).toHaveBeenCalled();
    // A second quit while draining is held too and starts no second drain.
    expect(t.beforeQuit().preventDefault).toHaveBeenCalled();
    await tick();
    expect(t.quit).not.toHaveBeenCalled();
    release();
    await tick();
    expect(t.drain.abortAll).toHaveBeenCalledTimes(1);
    expect(t.quit).toHaveBeenCalledTimes(1);
    expect(t.timers[0]?.cleared).toBe(true);
    // The re-issued quit passes through.
    expect(t.beforeQuit().preventDefault).not.toHaveBeenCalled();
  });

  it("quits anyway once the drain bound elapses", async () => {
    const t = setup(1, () => new Promise<void>(() => undefined));
    t.beforeQuit();
    expect(t.timers[0]?.ms).toBe(QUIT_DRAIN_TIMEOUT_MS);
    t.timers[0]?.fn();
    await tick();
    expect(t.quit).toHaveBeenCalledTimes(1);
  });

  it("quits when abortAll rejects", async () => {
    const t = setup(1, () => Promise.reject(new Error("boom")));
    t.beforeQuit();
    await tick();
    expect(t.quit).toHaveBeenCalledTimes(1);
  });
});

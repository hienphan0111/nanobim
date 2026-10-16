import { describe, expect, it, vi, afterEach } from "vitest";
import {
  BRIDGE_LIMITS,
  DeadlineExceededError,
  InFlightTracker,
  effectiveDeadline,
  withDeadline,
  type DeadlineClock,
} from "./limits.js";

const fakeClock: DeadlineClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

function fill(t: InFlightTracker, win: string, n: number) {
  return Array.from({ length: n }, (_, i) => {
    const r = t.tryAcquire(win, `r${i}`);
    if (!r.ok) throw new Error("unexpected");
    return r.release;
  });
}

describe("InFlightTracker", () => {
  it("rejects the 33rd acquire; other windows unaffected", () => {
    const t = new InFlightTracker();
    fill(t, "w1", 32);
    expect(t.tryAcquire("w1", "extra")).toEqual({ ok: false, code: "IPC_LIMIT_EXCEEDED", statusCode: 429 });
    expect(t.tryAcquire("w2", "extra").ok).toBe(true);
  });

  it("enforces a configured cap instead of the default", () => {
    const t = new InFlightTracker(2);
    fill(t, "w1", 2);
    expect(t.tryAcquire("w1", "extra")).toEqual({ ok: false, code: "IPC_LIMIT_EXCEEDED", statusCode: 429 });
  });

  it("allows acquire after release; double release is harmless", () => {
    const t = new InFlightTracker();
    const releases = fill(t, "w1", 32);
    releases[0]!();
    releases[0]!();
    expect(t.inFlightCount("w1")).toBe(31);
    expect(t.tryAcquire("w1", "new").ok).toBe(true);
    expect(t.tryAcquire("w1", "new2").ok).toBe(false);
  });

  it("rejects duplicate requestId at capacity without changing the count", () => {
    const t = new InFlightTracker();
    fill(t, "w1", 32);
    expect(t.tryAcquire("w1", "r0")).toEqual({ ok: false, code: "IPC_DUPLICATE_REQUEST", statusCode: 409 });
    expect(t.inFlightCount("w1")).toBe(32);
  });

  it("rejects duplicate below capacity; reusable after release", () => {
    const t = new InFlightTracker();
    const a = t.tryAcquire("w1", "x");
    if (!a.ok) throw new Error("unexpected");
    expect(t.tryAcquire("w1", "x")).toMatchObject({ ok: false, code: "IPC_DUPLICATE_REQUEST", statusCode: 409 });
    expect(t.inFlightCount("w1")).toBe(1);
    a.release();
    expect(t.tryAcquire("w1", "x").ok).toBe(true);
  });

  it("stale release never frees a newer acquisition of the same id", () => {
    const t = new InFlightTracker();
    const a = t.tryAcquire("w1", "x");
    if (!a.ok) throw new Error("unexpected");
    a.release();
    const b = t.tryAcquire("w1", "x");
    if (!b.ok) throw new Error("unexpected");
    a.release();
    expect(t.inFlightCount("w1")).toBe(1);
    expect(t.tryAcquire("w1", "x").ok).toBe(false);
    b.release();
    expect(t.inFlightCount("w1")).toBe(0);
  });

  it("same requestId on different windows is independent", () => {
    const t = new InFlightTracker();
    expect(t.tryAcquire("w1", "x").ok).toBe(true);
    expect(t.tryAcquire("w2", "x").ok).toBe(true);
  });

  it("count equals unreleased acquisitions for releases in any order", () => {
    const t = new InFlightTracker();
    const releases = fill(t, "w1", 10);
    for (const i of [7, 2, 9, 0, 5]) releases[i]!();
    expect(t.inFlightCount("w1")).toBe(5);
  });

  it("disposeWindow clears the window and makes old releases no-ops", () => {
    const t = new InFlightTracker();
    const [release] = fill(t, "w1", 1);
    t.disposeWindow("w1");
    expect(t.inFlightCount("w1")).toBe(0);
    const b = t.tryAcquire("w1", "r0");
    release!();
    expect(b.ok && t.inFlightCount("w1")).toBe(1);
  });
});

describe("effectiveDeadline", () => {
  it("defaults reads to 30 s and clamps to 60 s", () => {
    expect(effectiveDeadline(undefined, false)).toBe(BRIDGE_LIMITS.defaultReadDeadlineMs);
    expect(effectiveDeadline(5_000, false)).toBe(5_000);
    expect(effectiveDeadline(120_000, false)).toBe(60_000);
    expect(effectiveDeadline(120_000, true)).toBe(60_000);
    expect(effectiveDeadline(undefined, true)).toBe(60_000);
  });
});

describe("withDeadline", () => {
  afterEach(() => vi.useRealTimers());

  it("rejects at the deadline while the underlying work still completes", async () => {
    vi.useFakeTimers();
    let finish!: (v: string) => void;
    const work = new Promise<string>((r) => (finish = r));
    const guarded = withDeadline(work, 1_000, fakeClock);
    const assertion = expect(guarded).rejects.toBeInstanceOf(DeadlineExceededError);
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
    await expect(guarded).rejects.toMatchObject({ code: "DEADLINE_EXCEEDED" });
    finish("done");
    await expect(work).resolves.toBe("done");
  });

  it("resolves and clears the timer when work finishes first", async () => {
    vi.useFakeTimers();
    const guarded = withDeadline(Promise.resolve(42), 1_000, fakeClock);
    await expect(guarded).resolves.toBe(42);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates work rejection and clears the timer", async () => {
    vi.useFakeTimers();
    await expect(withDeadline(Promise.reject(new Error("boom")), 1_000, fakeClock)).rejects.toThrow("boom");
    expect(vi.getTimerCount()).toBe(0);
  });
});

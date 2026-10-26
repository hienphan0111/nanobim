import { describe, expect, it, vi } from "vitest";
import { AgentSupervisor, type AgentSupervisorDeps } from "./agent-supervisor.js";
import { createWillQuitHandler, memoizeSuccess } from "./agent-lifecycle.js";

describe("createWillQuitHandler", () => {
  it("awaits stop() once before quitting and lets the second will-quit pass", async () => {
    const order: string[] = [];
    let release!: () => void;
    const stop = vi.fn(() => new Promise<void>((r) => (release = () => (order.push("stopped"), r()))));
    const quit = vi.fn(() => order.push("quit"));
    const handler = createWillQuitHandler({ closers: [stop, () => undefined], quit });
    const first = { preventDefault: vi.fn() };
    handler(first);
    expect(first.preventDefault).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(quit).not.toHaveBeenCalled();
    const concurrent = { preventDefault: vi.fn() };
    handler(concurrent);
    expect(concurrent.preventDefault).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    release();
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
    expect(order).toEqual(["stopped", "quit"]);
    const second = { preventDefault: vi.fn() };
    handler(second);
    expect(second.preventDefault).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  it("still quits when a closer rejects or throws", async () => {
    const quit = vi.fn();
    const handler = createWillQuitHandler({
      closers: [() => Promise.reject(new Error("x")), () => { throw new Error("y"); }],
      quit,
    });
    handler({ preventDefault: () => undefined });
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  });
});

describe("memoizeSuccess", () => {
  it("computes once on success and retries after a failure", async () => {
    const compute = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error("no")).mockResolvedValue("h");
    const get = memoizeSuccess(compute);
    expect(compute).not.toHaveBeenCalled();
    await expect(get()).rejects.toThrow("no");
    const pending = get();
    expect(get()).toBe(pending);
    await expect(pending).resolves.toBe("h");
    await expect(get()).resolves.toBe("h");
    expect(compute).toHaveBeenCalledTimes(2);
  });
});

describe("agent supervisor wiring", () => {
  const deps = (platform: string) => ({
    platform,
    agentPath: "C:\\agent.exe",
    env: {},
    fileExists: async () => true,
    hashFile: async () => "a".repeat(64),
    spawn: vi.fn<AgentSupervisorDeps["spawn"]>(),
    clock: { now: () => 0, setTimeout: () => 0, clearTimeout: () => undefined },
    log: () => undefined,
    onListening: () => ({ close: () => undefined }),
  }) satisfies AgentSupervisorDeps;

  it("never spawns on a non-win32 platform", async () => {
    const d = deps("linux");
    const supervisor = new AgentSupervisor(d);
    await supervisor.start();
    expect(d.spawn).not.toHaveBeenCalled();
    expect(supervisor.state()).toBe("OFFLINE");
  });
});

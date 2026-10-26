import { describe, expect, it, vi } from "vitest";
import type { DeviceCredentialChannel } from "./agent-link.js";
import { createDeviceAgentSync } from "./device-agent-sync.js";

const H = 3_600_000;

function setup() {
  let now = 1_000_000;
  let signed = false;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextId = 1;
  const clock = {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (h: unknown) => void timers.delete(h as number),
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = end;
  };
  const enrollment = {
    check: vi.fn(async (_i: { agentOnlineSince: number | undefined }) => ({ status: "HANDED_OFF" as const })),
    resetSession: vi.fn(),
  };
  const channel = {
    set: vi.fn(async (_c: unknown) => "OK" as const),
    clear: vi.fn(async () => "OK" as const),
  } satisfies DeviceCredentialChannel;
  const logs: string[] = [];
  const sync = createDeviceAgentSync({ enrollment, isSignedIn: () => signed, clock, log: (l) => logs.push(l) });
  return { sync, enrollment, channel, advance, clock, logs, timers, setSigned: (v: boolean) => (signed = v) };
}

describe("createDeviceAgentSync", () => {
  it("does not check on READY while signed out; one check on signedIn", () => {
    const s = setup();
    s.sync.agentReady(s.channel);
    expect(s.enrollment.check).not.toHaveBeenCalled();
    s.setSigned(true);
    s.sync.signedIn();
    expect(s.enrollment.resetSession).toHaveBeenCalledOnce();
    expect(s.enrollment.check).toHaveBeenCalledTimes(1);
  });

  it("checks on READY when signed in, then hourly", () => {
    const s = setup();
    s.setSigned(true);
    s.sync.signedIn();
    expect(s.enrollment.check).not.toHaveBeenCalled();
    const readyAt = s.clock.now();
    s.sync.agentReady(s.channel);
    expect(s.enrollment.check).toHaveBeenCalledWith({ agentOnlineSince: readyAt });
    s.advance(H);
    expect(s.enrollment.check).toHaveBeenCalledTimes(2);
    s.advance(2 * H);
    expect(s.enrollment.check).toHaveBeenCalledTimes(4);
  });

  it("agentGone stops the timer; a new READY checks again with a fresh agentOnlineSince", () => {
    const s = setup();
    s.setSigned(true);
    s.sync.agentReady(s.channel);
    s.sync.agentGone();
    expect(s.timers.size).toBe(0);
    s.advance(3 * H);
    expect(s.enrollment.check).toHaveBeenCalledTimes(1);
    const again = s.clock.now();
    s.sync.agentReady(s.channel);
    expect(s.enrollment.check).toHaveBeenCalledTimes(2);
    expect(s.enrollment.check).toHaveBeenLastCalledWith({ agentOnlineSince: again });
  });

  it("signedOut stops the timer and clears the agent once", async () => {
    const s = setup();
    s.setSigned(true);
    s.sync.agentReady(s.channel);
    s.setSigned(false);
    await s.sync.signedOut();
    expect(s.timers.size).toBe(0);
    expect(s.channel.clear).toHaveBeenCalledTimes(1);
    s.advance(3 * H);
    expect(s.enrollment.check).toHaveBeenCalledTimes(1);
  });

  it("signedOut without a channel is a no-op", async () => {
    const s = setup();
    await expect(s.sync.signedOut()).resolves.toBeUndefined();
  });

  it("handOff forwards while signed in and drops after sign-out", async () => {
    const s = setup();
    const cred = { deviceId: "d", token: "t", expiresAt: "e" };
    await s.sync.handOff.set(cred); // no channel
    s.setSigned(true);
    s.sync.agentReady(s.channel);
    await s.sync.handOff.set(cred);
    expect(s.channel.set).toHaveBeenCalledTimes(1);
    s.setSigned(false);
    await s.sync.handOff.set(cred);
    expect(s.channel.set).toHaveBeenCalledTimes(1);
    await s.sync.handOff.clear();
    expect(s.channel.clear).toHaveBeenCalledTimes(1);
  });

  it("a rejected check is logged and the hourly cycle continues", async () => {
    const s = setup();
    s.enrollment.check.mockRejectedValueOnce(new Error("boom"));
    s.setSigned(true);
    s.sync.agentReady(s.channel);
    await Promise.resolve();
    await Promise.resolve();
    expect(s.logs).toEqual(["device.sync CHECK_FAILED"]);
    s.advance(H);
    expect(s.enrollment.check).toHaveBeenCalledTimes(2);
  });
});

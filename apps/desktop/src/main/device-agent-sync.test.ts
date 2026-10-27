import { describe, expect, it, vi } from "vitest";
import { AuthSession, DEVICE_ID_KEY, InMemoryCredentialVault, LogoutCoordinator, storeDeviceCredential, storeDeviceCredentialMeta } from "@mach-bim/desktop-auth";
import type { DeviceCredentialChannel } from "./agent-link.js";
import { createDeviceAgentSync } from "./device-agent-sync.js";
import { createDeviceEnrollment } from "./device-enrollment.js";
import type { EnrollmentResult } from "./device-enrollment.js";

const H = 3_600_000;

function setup(isSignedIn?: () => boolean) {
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
    check: vi.fn(async (_i: { agentOnlineSince: number | undefined }): Promise<EnrollmentResult> => ({ status: "HANDED_OFF" })),
    resetSession: vi.fn(),
    revokeLocal: vi.fn(async (): Promise<"OK" | "CLEANUP_FAILED"> => "OK"),
  };
  const channel = {
    set: vi.fn(async (_c: unknown) => "OK" as const),
    clear: vi.fn(async () => "OK" as const),
  } satisfies DeviceCredentialChannel;
  const logs: string[] = [];
  const sync = createDeviceAgentSync({ enrollment, isSignedIn: isSignedIn ?? (() => signed), clock, log: (l) => logs.push(l) });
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

  it.each([H / 2, 2 * H])("reauthentication checks immediately and resumes hourly checks after %i ms", (delay) => {
    const s = setup();
    s.setSigned(true);
    s.sync.agentReady(s.channel);
    const readyAt = s.clock.now();
    s.setSigned(false); // Token expiry does not invoke the logout disposer.
    s.advance(delay);
    s.setSigned(true);
    s.sync.signedIn();
    expect(s.enrollment.check).toHaveBeenCalledTimes(2);
    expect(s.enrollment.check).toHaveBeenLastCalledWith({ agentOnlineSince: readyAt });
    expect(s.timers.size).toBe(1);
    s.advance(H);
    expect(s.enrollment.check).toHaveBeenCalledTimes(3);
  });

  it("re-sends to a restarted agent when READY overlaps the old hand-off", async () => {
    const s = setup();
    const vault = new InMemoryCredentialVault();
    const deviceId = "11111111-1111-4111-8111-111111111111";
    await vault.set(DEVICE_ID_KEY, deviceId);
    const cred = { deviceId, token: "synthetic-device", expiresAt: new Date(s.clock.now() + 10 * H).toISOString() };
    await storeDeviceCredential(vault, cred.token);
    await storeDeviceCredentialMeta(vault, { deviceId, expiresAt: cred.expiresAt, lastRotatedAt: new Date(s.clock.now()).toISOString() });
    const enrollment = createDeviceEnrollment({
      vault,
      backend: { enroll: vi.fn(), rotate: vi.fn() },
      getAccessToken: () => "synthetic-access",
      clock: s.clock,
      os: { hostname: () => "synthetic-host", release: () => "synthetic-os" },
      agentBuildHash: () => "a".repeat(64),
      handOff: s.sync.handOff,
      log: (line) => s.logs.push(line),
    });
    // Preserve the real manager's single-flight behavior in this lifecycle test.
    s.enrollment.check.mockImplementation(enrollment.check);
    let finishSet!: () => void;
    const pendingSet = new Promise<void>((resolve) => { finishSet = resolve; });
    let reachedSet!: () => void;
    const reached = new Promise<void>((resolve) => { reachedSet = resolve; });
    s.channel.set.mockImplementationOnce(async () => { reachedSet(); await pendingSet; return "OK"; });
    s.setSigned(true);
    s.sync.agentReady(s.channel);
    await reached;
    s.sync.agentGone();
    const nextChannel = { set: vi.fn(async () => "OK" as const), clear: vi.fn(async () => "OK" as const) };
    s.sync.agentReady(nextChannel);
    expect(nextChannel.set).not.toHaveBeenCalled();
    finishSet();
    await vi.waitFor(() => expect(nextChannel.set).toHaveBeenCalledWith(cred));
    expect(s.timers.size).toBe(1);
  });

  it("drops an in-flight hand-off during logout before AuthSession is cleared, retaining enrollment", async () => {
    const vault = new InMemoryCredentialVault();
    const session = new AuthSession({ vault, now: () => 0 });
    await session.signIn({ accessToken: "synthetic-access", expiresAt: H, userId: "u", capabilities: [] });
    const deleteEntry = vi.spyOn(vault, "delete");
    const s = setup(() => session.state() === "SIGNED_IN");
    let finishCheck!: () => void;
    const pendingCheck = new Promise<void>((resolve) => { finishCheck = resolve; });
    const cred = { deviceId: "d", token: "synthetic-device", expiresAt: "e" };
    s.enrollment.check.mockImplementationOnce(async () => {
      await pendingCheck;
      await s.sync.handOff.set(cred);
      return { status: "HANDED_OFF" };
    });
    s.sync.agentReady(s.channel);
    const check = s.enrollment.check.mock.results[0]!.value;
    let finishDisposing!: () => void;
    const disposing = new Promise<void>((resolve) => { finishDisposing = resolve; });
    let reachedDisposer!: () => void;
    const reached = new Promise<void>((resolve) => { reachedDisposer = resolve; });
    const logout = new LogoutCoordinator({
      session,
      disposers: [() => s.sync.signedOut(), () => { reachedDisposer(); return disposing; }],
    }).logout();
    await reached;
    try {
      expect(session.state()).toBe("SIGNED_IN");
      expect(s.channel.clear).toHaveBeenCalledTimes(1);
      finishCheck();
      await check;
      expect(s.channel.set).not.toHaveBeenCalled();
      s.sync.agentGone();
      s.sync.agentReady(s.channel);
      s.advance(H);
      expect(s.enrollment.check).toHaveBeenCalledTimes(1);
      expect(s.timers.size).toBe(0);
      expect(deleteEntry).not.toHaveBeenCalled();
    } finally {
      finishDisposing();
      await logout;
    }
    expect(deleteEntry.mock.calls).toEqual([["mach-bim/refresh/u"]]);
    await session.signIn({ accessToken: "synthetic-access", expiresAt: H, userId: "u", capabilities: [] });
    s.sync.signedIn();
    await s.sync.handOff.set(cred);
    expect(s.channel.set).toHaveBeenCalledTimes(1);
    expect(s.enrollment.check).toHaveBeenCalledTimes(2);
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

  it("revokedLocally stops the timer and returns the manager's revokeLocal result without clearing itself", async () => {
    const s = setup();
    s.setSigned(true);
    s.sync.agentReady(s.channel);
    await expect(s.sync.revokedLocally()).resolves.toBe("OK");
    expect(s.enrollment.revokeLocal).toHaveBeenCalledOnce();
    expect(s.channel.clear).not.toHaveBeenCalled();
    expect(s.timers.size).toBe(0);
    s.enrollment.revokeLocal.mockResolvedValueOnce("CLEANUP_FAILED");
    await expect(s.sync.revokedLocally()).resolves.toBe("CLEANUP_FAILED");
  });

  it.each([
    ["OK", "OK", []],
    ["UNSUPPORTED", "OK", []],
    ["FAILED", "FAILED", ["device.sync CLEAR_FAILED"]],
  ] as const)("channel.clear %s maps to handOff.clear %s", async (raw, mapped, logged) => {
    const s = setup();
    s.setSigned(true);
    s.sync.agentReady(s.channel);
    s.channel.clear.mockResolvedValueOnce(raw as never);
    await expect(s.sync.handOff.clear()).resolves.toBe(mapped);
    s.channel.clear.mockResolvedValueOnce(raw as never);
    s.logs.length = 0;
    await s.sync.signedOut();
    expect(s.logs).toEqual(logged);
  });

  it("handOff.clear maps a rejection to FAILED and no channel to OK", async () => {
    const s = setup();
    await expect(s.sync.handOff.clear()).resolves.toBe("OK");
    s.setSigned(true);
    s.sync.agentReady(s.channel);
    s.channel.clear.mockRejectedValueOnce(new Error("x"));
    await expect(s.sync.handOff.clear()).resolves.toBe("FAILED");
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

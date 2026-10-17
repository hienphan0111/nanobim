import { afterEach, describe, expect, it, vi } from "vitest";
import { DEVICE_CREDENTIAL_KEY, DEVICE_ID_KEY } from "./device-credential.js";
import { LogoutCoordinator } from "./logout.js";
import { AuthSession, InMemoryCredentialVault } from "./session-store.js";

const setup = async (
  extra: Partial<ConstructorParameters<typeof LogoutCoordinator>[0]> = {},
) => {
  const vault = new InMemoryCredentialVault();
  const session = new AuthSession({ vault, now: () => 0 });
  await session.signIn({
    accessToken: "A",
    refreshToken: "R",
    expiresAt: 1000,
    userId: "u1",
    capabilities: [],
  });
  await vault.set("mach-bim/device/x", "DEVICE");
  const coordinator = new LogoutCoordinator({ session, disposers: [], ...extra });
  return { vault, session, coordinator };
};

afterEach(() => vi.useRealTimers());

describe("LogoutCoordinator", () => {
  it("blocks new jobs once logout begins", async () => {
    const { coordinator } = await setup();
    expect(coordinator.canStartJob()).toBe(true);
    const pending = coordinator.logout();
    expect(coordinator.canStartJob()).toBe(false);
    await pending;
  });

  it("awaits a commit that finishes during logout", async () => {
    const { coordinator, session } = await setup();
    const commit = coordinator.registerCommit("c1");
    const result = coordinator.logout();
    await Promise.resolve();
    expect(session.state()).toBe("SIGNED_IN");
    commit.done();
    expect((await result).pendingCommits).toEqual([]);
    expect(session.state()).toBe("SIGNED_OUT");
  });

  it("blocks jobs and shares the logout promise inside a reentrant disposer", async () => {
    let nested: Promise<unknown> | undefined;
    const dispose = vi.fn(() => {
      expect(coordinator.canStartJob()).toBe(false);
      nested = coordinator.logout();
    });
    const { coordinator } = await setup({ disposers: [dispose] });
    const result = coordinator.logout();
    await result;
    expect(nested).toBe(result);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("awaits commits registered during the checkpoint wait without resetting the deadline", async () => {
    vi.useFakeTimers();
    const { coordinator, session } = await setup();
    const first = coordinator.registerCommit("first");
    const result = coordinator.logout({ checkpointTimeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(1000);
    const late = coordinator.registerCommit("late");
    first.done();
    await vi.advanceTimersByTimeAsync(3999);
    expect(session.state()).toBe("SIGNED_IN");
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).pendingCommits).toEqual(["late"]);
    expect(session.state()).toBe("SIGNED_OUT");
    // Reaching the timeout must leave the commit free to finish normally.
    late.done();
  });

  it("reports commits that never finish after the timeout", async () => {
    vi.useFakeTimers();
    const { coordinator, session } = await setup();
    coordinator.registerCommit("stuck");
    const done = coordinator.registerCommit("ok");
    const result = coordinator.logout({ checkpointTimeoutMs: 5000 });
    done.done();
    await vi.advanceTimersByTimeAsync(5000);
    expect((await result).pendingCommits).toEqual(["stuck"]);
    expect(session.state()).toBe("SIGNED_OUT");
  });

  it("keeps going when a disposer throws", async () => {
    const second = vi.fn();
    const { coordinator, session } = await setup({
      disposers: [() => { throw new Error("boom"); }, second, async () => { throw new Error("x"); }],
    });
    const result = await coordinator.logout();
    expect(second).toHaveBeenCalled();
    expect(result).toMatchObject({ disposed: 1, disposerErrors: 2 });
    expect(session.state()).toBe("SIGNED_OUT");
  });

  it("revokes the refresh token remotely and swallows failures", async () => {
    const revokeRemote = vi.fn().mockResolvedValue(undefined);
    const ok = await setup({ revokeRemote });
    expect((await ok.coordinator.logout()).remoteRevoked).toBe(true);
    expect(revokeRemote).toHaveBeenCalledWith("R");

    const failing = await setup({ revokeRemote: () => Promise.reject(new Error("net")) });
    expect((await failing.coordinator.logout()).remoteRevoked).toBe(false);
    expect(failing.session.state()).toBe("SIGNED_OUT");
  });

  it("preserves device credentials and removes the refresh token", async () => {
    const { coordinator, vault } = await setup();
    await coordinator.logout();
    expect(await vault.get("mach-bim/device/x")).toBe("DEVICE");
    expect(await vault.get("mach-bim/refresh/u1")).toBeUndefined();
  });

  it("leaves device credential and deviceId untouched and pauses sync", async () => {
    const pauseAgentSync = vi.fn();
    const { coordinator, vault } = await setup({ pauseAgentSync });
    await vault.set(DEVICE_ID_KEY, "ID");
    await vault.set(DEVICE_CREDENTIAL_KEY, "CRED");
    await coordinator.logout();
    expect(await vault.get(DEVICE_ID_KEY)).toBe("ID");
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBe("CRED");
    expect(pauseAgentSync).toHaveBeenCalledTimes(1);
  });

  it("is idempotent", async () => {
    const { coordinator } = await setup();
    expect(coordinator.logout()).toBe(coordinator.logout());
  });
});

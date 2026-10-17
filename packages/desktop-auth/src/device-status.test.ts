import { describe, expect, it, vi } from "vitest";
import { DEVICE_CREDENTIAL_KEY, DEVICE_ID_KEY, ensureDeviceId } from "./device-credential.js";
import { handleDeviceStatus, type DeviceStatus } from "./device-status.js";
import { InMemoryCredentialVault } from "./session-store.js";

const setup = async () => {
  const vault = new InMemoryCredentialVault();
  const deviceId = await ensureDeviceId(vault, { firstLoginCompleted: true });
  await vault.set(DEVICE_CREDENTIAL_KEY, "CRED");
  const agent = { stopSync: vi.fn(), setReadOnlyCache: vi.fn() };
  return { vault, agent, deviceId };
};

describe("handleDeviceStatus", () => {
  it("REVOKED deletes credential and deviceId, stops sync once, idempotently", async () => {
    const { vault, agent, deviceId } = await setup();
    await handleDeviceStatus("REVOKED", { vault, agent });
    await handleDeviceStatus("REVOKED", { vault, agent });
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBeUndefined();
    expect(await vault.get(DEVICE_ID_KEY)).toBeUndefined();
    expect(agent.stopSync).toHaveBeenCalledTimes(1);
    const next = await ensureDeviceId(vault, { firstLoginCompleted: true });
    expect(next).not.toBe(deviceId);
  });

  it("EXPIRED goes read-only, keeps entries and requests re-enrollment", async () => {
    const { vault, agent, deviceId } = await setup();
    expect(await handleDeviceStatus("EXPIRED", { vault, agent })).toBe("REQUEST_REENROLLMENT");
    expect(agent.setReadOnlyCache).toHaveBeenCalledTimes(1);
    expect(agent.stopSync).not.toHaveBeenCalled();
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBe("CRED");
    expect(await vault.get(DEVICE_ID_KEY)).toBe(deviceId);
  });

  it("ACTIVE and unknown values do nothing", async () => {
    const { vault, agent, deviceId } = await setup();
    await handleDeviceStatus("ACTIVE", { vault, agent });
    await handleDeviceStatus("revoked" as DeviceStatus, { vault, agent });
    expect(agent.stopSync).not.toHaveBeenCalled();
    expect(agent.setReadOnlyCache).not.toHaveBeenCalled();
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBe("CRED");
    expect(await vault.get(DEVICE_ID_KEY)).toBe(deviceId);
  });
});

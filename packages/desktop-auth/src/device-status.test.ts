import { describe, expect, it, vi } from "vitest";
import { DEVICE_CREDENTIAL_KEY, DEVICE_ID_KEY, ensureDeviceId } from "./device-credential.js";
import { handleDeviceStatus, type DeviceStatus } from "./device-status.js";
import { InMemoryCredentialVault } from "./session-store.js";

const OTHER_DEVICE_ID = "00000000-0000-4000-8000-000000000000";

const setup = async () => {
  const vault = new InMemoryCredentialVault();
  const deviceId = await ensureDeviceId(vault, { firstLoginCompleted: true });
  if (deviceId === undefined) throw new Error("deviceId not created");
  await vault.set(DEVICE_CREDENTIAL_KEY, "CRED");
  const agent = { stopSync: vi.fn(), setReadOnlyCache: vi.fn() };
  return { vault, agent, deviceId };
};

describe("handleDeviceStatus", () => {
  it("REVOKED deletes credential and deviceId, stops sync once, idempotently", async () => {
    const { vault, agent, deviceId } = await setup();
    await handleDeviceStatus({ deviceId, status: "REVOKED" }, { vault, agent });
    await handleDeviceStatus({ deviceId, status: "REVOKED" }, { vault, agent });
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBeUndefined();
    expect(await vault.get(DEVICE_ID_KEY)).toBeUndefined();
    expect(agent.stopSync).toHaveBeenCalledTimes(1);
    const next = await ensureDeviceId(vault, { firstLoginCompleted: true });
    expect(next).not.toBe(deviceId);
  });

  it("REVOKED retries stopSync after it failed, with the credential already gone", async () => {
    const { vault, agent, deviceId } = await setup();
    agent.stopSync.mockRejectedValueOnce(new Error("agent down"));
    await expect(handleDeviceStatus({ deviceId, status: "REVOKED" }, { vault, agent })).rejects.toThrow();
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBeUndefined();
    await handleDeviceStatus({ deviceId, status: "REVOKED" }, { vault, agent });
    expect(agent.stopSync).toHaveBeenCalledTimes(2);
    expect(await vault.get(DEVICE_ID_KEY)).toBeUndefined();
  });

  it("ignores a REVOKED report without a deviceId even when no id is stored", async () => {
    const { vault, agent } = await setup();
    await vault.delete(DEVICE_ID_KEY);
    const report = { status: "REVOKED" } as unknown as Parameters<typeof handleDeviceStatus>[0];
    expect(await handleDeviceStatus(report, { vault, agent })).toBe("NONE");
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBe("CRED");
    expect(agent.stopSync).not.toHaveBeenCalled();
  });

  it("ignores REVOKED and EXPIRED for another or a previous deviceId", async () => {
    const { vault, agent, deviceId } = await setup();
    await handleDeviceStatus({ deviceId: OTHER_DEVICE_ID, status: "REVOKED" }, { vault, agent });
    await handleDeviceStatus({ deviceId: OTHER_DEVICE_ID, status: "EXPIRED" }, { vault, agent });
    expect(agent.stopSync).not.toHaveBeenCalled();
    expect(agent.setReadOnlyCache).not.toHaveBeenCalled();
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBe("CRED");
    expect(await vault.get(DEVICE_ID_KEY)).toBe(deviceId);
  });

  it("EXPIRED goes read-only, keeps entries and requests re-enrollment", async () => {
    const { vault, agent, deviceId } = await setup();
    expect(await handleDeviceStatus({ deviceId, status: "EXPIRED" }, { vault, agent })).toBe(
      "REQUEST_REENROLLMENT",
    );
    expect(agent.setReadOnlyCache).toHaveBeenCalledTimes(1);
    expect(agent.stopSync).not.toHaveBeenCalled();
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBe("CRED");
    expect(await vault.get(DEVICE_ID_KEY)).toBe(deviceId);
  });

  it("ACTIVE and unknown values do nothing", async () => {
    const { vault, agent, deviceId } = await setup();
    await handleDeviceStatus({ deviceId, status: "ACTIVE" }, { vault, agent });
    await handleDeviceStatus({ deviceId, status: "revoked" as DeviceStatus }, { vault, agent });
    expect(agent.stopSync).not.toHaveBeenCalled();
    expect(agent.setReadOnlyCache).not.toHaveBeenCalled();
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBe("CRED");
    expect(await vault.get(DEVICE_ID_KEY)).toBe(deviceId);
  });
});

import { DEVICE_CREDENTIAL_KEY, DEVICE_ID_KEY } from "./device-credential.js";
import type { CredentialVault } from "./session-store.js";

export type DeviceStatus = "ACTIVE" | "EXPIRED" | "REVOKED";

export interface DeviceStatusAgent {
  stopSync(): void | Promise<void>;
  setReadOnlyCache(): void | Promise<void>;
}

export type DeviceStatusOutcome = "NONE" | "SYNC_STOPPED" | "REQUEST_REENROLLMENT";

const STATUSES: readonly string[] = ["ACTIVE", "EXPIRED", "REVOKED"];

/**
 * Applies a device status taken from an authenticated backend response in main.
 * Never call it with renderer input; unknown values are ignored as a backstop.
 * EXPIRED never rotates: recovery is re-enrollment. Drafts are never touched.
 */
export async function handleDeviceStatus(
  status: DeviceStatus,
  deps: { vault: CredentialVault; agent: DeviceStatusAgent },
): Promise<DeviceStatusOutcome> {
  const raw: unknown = status;
  if (typeof raw !== "string" || !STATUSES.includes(raw)) return "NONE";

  if (status === "REVOKED") {
    const hadCredential = (await deps.vault.get(DEVICE_CREDENTIAL_KEY)) !== undefined;
    const hadDeviceId = (await deps.vault.get(DEVICE_ID_KEY)) !== undefined;
    await deps.vault.delete(DEVICE_CREDENTIAL_KEY);
    // A revoked id is never reused; re-enrollment mints a new UUID.
    await deps.vault.delete(DEVICE_ID_KEY);
    // Repeated REVOKED finds nothing to remove, so stopSync runs once.
    if (hadCredential || hadDeviceId) await deps.agent.stopSync();
    return "SYNC_STOPPED";
  }
  if (status === "EXPIRED") {
    await deps.agent.setReadOnlyCache();
    return "REQUEST_REENROLLMENT";
  }
  return "NONE";
}

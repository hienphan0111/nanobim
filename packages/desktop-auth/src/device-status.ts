import { DEVICE_CREDENTIAL_KEY, DEVICE_ID_KEY } from "./device-credential.js";
import type { CredentialVault } from "./session-store.js";

export type DeviceStatus = "ACTIVE" | "EXPIRED" | "REVOKED";

/** The deviceId and status of a Device from an authenticated backend response (#71). */
export interface DeviceStatusReport {
  deviceId: string;
  status: DeviceStatus;
}

export interface DeviceStatusAgent {
  stopSync(): void | Promise<void>;
  setReadOnlyCache(): void | Promise<void>;
}

export type DeviceStatusOutcome = "NONE" | "SYNC_STOPPED" | "REQUEST_REENROLLMENT";

const STATUSES: readonly string[] = ["ACTIVE", "EXPIRED", "REVOKED"];

/**
 * Applies a device status taken from an authenticated backend response in main.
 * Never call it with renderer input; unknown values are ignored as a backstop.
 * A report for any device but this one (listDevices, revoking another device, a stale
 * response from before re-enrollment) is ignored so it cannot wipe this enrollment.
 * EXPIRED never rotates: recovery is re-enrollment. Drafts are never touched.
 */
export async function handleDeviceStatus(
  report: DeviceStatusReport,
  deps: { vault: CredentialVault; agent: DeviceStatusAgent },
): Promise<DeviceStatusOutcome> {
  const raw: unknown = report.status;
  if (typeof raw !== "string" || !STATUSES.includes(raw)) return "NONE";
  const reported: unknown = report.deviceId;
  if (typeof reported !== "string" || (await deps.vault.get(DEVICE_ID_KEY)) !== reported) return "NONE";

  if (report.status === "REVOKED") {
    await deps.vault.delete(DEVICE_CREDENTIAL_KEY);
    await deps.agent.stopSync();
    // Deleted last so a failed stopSync is retried; once gone, a repeated REVOKED is a no-op.
    // A revoked id is never reused; re-enrollment mints a new UUID.
    await deps.vault.delete(DEVICE_ID_KEY);
    return "SYNC_STOPPED";
  }
  if (report.status === "EXPIRED") {
    await deps.agent.setReadOnlyCache();
    return "REQUEST_REENROLLMENT";
  }
  return "NONE";
}

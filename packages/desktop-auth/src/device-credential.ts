import { randomUUID } from "node:crypto";
import type { CredentialVault } from "./session-store.js";

export const DEVICE_ID_KEY = "mach-bim/device-id";
export const DEVICE_CREDENTIAL_KEY = "mach-bim/device-credential";
export const DEVICE_CREDENTIAL_AUDIENCE = "mach-agent";

export interface DeviceCredentialPolicy {
  /** Rotate once the agent has been online this long since the last rotation. */
  rotateAfterOnlineMs: number;
}

export const DEFAULT_DEVICE_CREDENTIAL_POLICY: DeviceCredentialPolicy = {
  rotateAfterOnlineMs: 24 * 60 * 60 * 1000,
};

/** Non-secret metadata of the opaque device credential (#71 device-credential-metadata). */
export interface DeviceCredentialMetadata {
  audience: string;
  scope: string;
  capabilities: string[];
  /** ISO 8601 date-time. */
  expiresAt: string;
}

export type DeviceCredentialErrorCode = "AUDIENCE_MISMATCH" | "SCOPE_MISMATCH";

export class DeviceCredentialError extends Error {
  readonly code: DeviceCredentialErrorCode;

  constructor(code: DeviceCredentialErrorCode) {
    // The message never embeds credential metadata or values.
    super(`Invalid device credential: ${code}`);
    this.name = "DeviceCredentialError";
    this.code = code;
  }
}

export interface EnsureDeviceIdOptions {
  /** True once the first OIDC login has succeeded; no id is created before. */
  firstLoginCompleted: boolean;
}

/** Returns the persisted deviceId, if any, without creating one. */
export function getDeviceId(vault: CredentialVault): Promise<string | undefined> {
  return vault.get(DEVICE_ID_KEY);
}

/**
 * Returns the stable per-user deviceId, creating a UUID v4 only after the first
 * successful login. Returns undefined when none exists and login has not happened.
 */
export async function ensureDeviceId(
  vault: CredentialVault,
  options: EnsureDeviceIdOptions,
): Promise<string | undefined> {
  const existing = await vault.get(DEVICE_ID_KEY);
  if (existing !== undefined) return existing;
  if (!options.firstLoginCompleted) return undefined;
  const deviceId = randomUUID();
  await vault.set(DEVICE_ID_KEY, deviceId);
  return deviceId;
}

/** Throws DeviceCredentialError unless the metadata is an agent credential for this device. */
export function validateDeviceCredential(cred: DeviceCredentialMetadata, deviceId: string): void {
  if (cred.audience !== DEVICE_CREDENTIAL_AUDIENCE) throw new DeviceCredentialError("AUDIENCE_MISMATCH");
  if (cred.scope !== `device:${deviceId}`) throw new DeviceCredentialError("SCOPE_MISMATCH");
}

/** The credential value lives only in its own vault entry. */
export function storeDeviceCredential(vault: CredentialVault, value: string): Promise<void> {
  return vault.set(DEVICE_CREDENTIAL_KEY, value);
}

export function loadDeviceCredential(vault: CredentialVault): Promise<string | undefined> {
  return vault.get(DEVICE_CREDENTIAL_KEY);
}

export type RotationDecision = "NONE" | "ROTATE" | "CREDENTIAL_EXPIRED";

export interface RotationInput {
  /** Epoch milliseconds. */
  now: number;
  lastRotatedAt: number;
  /** Epoch milliseconds the agent has been online since; undefined when offline. */
  agentOnlineSince: number | undefined;
  /** Epoch milliseconds from the backend's credentialMetadata.expiresAt; the client never computes a TTL. */
  expiresAt: number;
  mainRequested: boolean;
}

/** Pure decision; never sets device status, which is backend-owned. */
export function rotationDecision(
  input: RotationInput,
  policy: DeviceCredentialPolicy = DEFAULT_DEVICE_CREDENTIAL_POLICY,
): RotationDecision {
  // Fail closed: an unparseable expiry must not read as "never expires".
  if (!Number.isFinite(input.expiresAt) || input.now >= input.expiresAt) return "CREDENTIAL_EXPIRED";
  if (input.mainRequested) return "ROTATE";
  if (input.agentOnlineSince === undefined) return "NONE";
  const onlineSince = Math.max(input.agentOnlineSince, input.lastRotatedAt);
  return input.now - onlineSince > policy.rotateAfterOnlineMs ? "ROTATE" : "NONE";
}

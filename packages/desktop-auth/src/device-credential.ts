import { randomUUID } from "node:crypto";
import type { CredentialVault } from "./session-store.js";

export const DEVICE_ID_KEY = "mach-bim/device-id";
export const DEVICE_CREDENTIAL_KEY = "mach-bim/device-credential";
export const DEVICE_CREDENTIAL_META_KEY = "mach-bim/device-credential-meta";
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

/** Non-secret credential state kept next to the token so main can decide enroll/rotate/hand-off. */
export interface StoredDeviceCredentialMeta {
  /** uuid */
  deviceId: string;
  /** ISO 8601, server-issued. */
  expiresAt: string;
  /** ISO 8601, local clock time of the last successful enroll or rotate. */
  lastRotatedAt: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Persists exactly the three meta keys; extra keys (e.g. a token) are dropped. */
export function storeDeviceCredentialMeta(vault: CredentialVault, meta: StoredDeviceCredentialMeta): Promise<void> {
  const { deviceId, expiresAt, lastRotatedAt } = meta;
  return vault.set(DEVICE_CREDENTIAL_META_KEY, JSON.stringify({ deviceId, expiresAt, lastRotatedAt }));
}

/** Returns undefined for a missing or unusable entry; never throws on bad content. */
export async function loadDeviceCredentialMeta(vault: CredentialVault): Promise<StoredDeviceCredentialMeta | undefined> {
  const raw = await vault.get(DEVICE_CREDENTIAL_META_KEY);
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { deviceId, expiresAt, lastRotatedAt } = parsed as Record<string, unknown>;
  if (typeof deviceId !== "string" || !UUID_PATTERN.test(deviceId)) return undefined;
  if (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) return undefined;
  if (typeof lastRotatedAt !== "string" || Number.isNaN(Date.parse(lastRotatedAt))) return undefined;
  return { deviceId, expiresAt, lastRotatedAt };
}

/** Attempts every delete, then rethrows the first error. */
async function deleteAll(vault: CredentialVault, keys: string[]): Promise<void> {
  // async wrapper turns a synchronous throw from a vault adapter into a rejection, so later deletes still run.
  const results = await Promise.allSettled(keys.map(async (key) => vault.delete(key)));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
}

/** Removes device id, credential and meta (revoked / full re-enrollment). */
export function clearDeviceEnrollment(vault: CredentialVault): Promise<void> {
  return deleteAll(vault, [DEVICE_ID_KEY, DEVICE_CREDENTIAL_KEY, DEVICE_CREDENTIAL_META_KEY]);
}

/** Removes credential and meta but keeps the device id (rotate 401 / DEVICE_EXPIRED). */
export function clearDeviceCredential(vault: CredentialVault): Promise<void> {
  return deleteAll(vault, [DEVICE_CREDENTIAL_KEY, DEVICE_CREDENTIAL_META_KEY]);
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

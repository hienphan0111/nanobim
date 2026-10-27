import {
  DEVICE_ID_KEY,
  DeviceCredentialError,
  clearDeviceCredential,
  clearDeviceEnrollment,
  ensureDeviceId,
  loadDeviceCredential,
  loadDeviceCredentialMeta,
  rotationDecision,
  storeDeviceCredential,
  storeDeviceCredentialMeta,
  validateDeviceCredential,
} from "@mach-bim/desktop-auth";
import type { CredentialVault, DeviceCredentialMetadata } from "@mach-bim/desktop-auth";
import type { DeviceBackend, DeviceCallOutcome } from "./device-backend.js";

export interface HandOffCredential {
  deviceId: string;
  token: string;
  expiresAt: string;
}

export interface DeviceEnrollmentDeps {
  vault: CredentialVault;
  backend: DeviceBackend;
  getAccessToken(): string | undefined | Promise<string | undefined>;
  clock: { now(): number };
  os: { hostname(): string; release(): string };
  agentBuildHash(): string;
  handOff: { set(cred: HandOffCredential): void | Promise<void>; clear(): Promise<"OK" | "FAILED"> };
  log(line: string): void;
}

export type EnrollmentResult =
  | { status: "ENROLLED" | "ROTATED" | "HANDED_OFF" | "RETRY_LATER" | "FAILED" | "REVOKED" }
  | { status: "SKIPPED"; reason: "REVOKED_THIS_SESSION" };

export interface DeviceEnrollment {
  check(input: { agentOnlineSince: number | undefined }): Promise<EnrollmentResult>;
  resetSession(): void;
  /**
   * This device was revoked through the app: fence and await any in-flight check, delete local
   * enrollment state and clear the agent, then skip enrollment until the next explicit sign-in.
   * Never throws.
   */
  revokeLocal(): Promise<"OK" | "CLEANUP_FAILED">;
}

const HOSTNAME_MAX = 255;
const OS_BUILD_MAX = 128;

const bounded = (value: string, max: number): string => (value.length === 0 ? "unknown" : value.slice(0, max));

// The backend error schema allows arbitrary strings; logs accept code identifiers only.
const logCode = (code: string | undefined): string =>
  code !== undefined && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "UNKNOWN";

function asMetadata(value: unknown): DeviceCredentialMetadata | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const m = value as Record<string, unknown>;
  if (typeof m["audience"] !== "string" || typeof m["scope"] !== "string" || typeof m["expiresAt"] !== "string") {
    return undefined;
  }
  if (!Array.isArray(m["capabilities"])) return undefined;
  return value as DeviceCredentialMetadata;
}

export function createDeviceEnrollment(deps: DeviceEnrollmentDeps): DeviceEnrollment {
  const { vault, backend, handOff, log } = deps;
  let revokedThisSession = false;
  let inFlight: Promise<EnrollmentResult> | undefined;
  // Bumped by revokeLocal; a check that started under an older epoch must not write or hand off.
  let epoch = 0;
  // Pending this-device cleanup; every check waits for it before reading the vault.
  let cleanup: Promise<"OK" | "CLEANUP_FAILED"> | undefined;
  const skipped: EnrollmentResult = { status: "SKIPPED", reason: "REVOKED_THIS_SESSION" };
  const stale = (ep: number): boolean => ep !== epoch;

  async function applyOk(ep: number, op: "enroll" | "rotate", deviceId: string, outcome: Extract<DeviceCallOutcome, { kind: "ok" }>): Promise<EnrollmentResult> {
    const metadata = asMetadata(outcome.credential.metadata);
    try {
      if (metadata === undefined) {
        log(`device.${op} INVALID_CREDENTIAL MALFORMED`);
        return { status: "FAILED" };
      }
      validateDeviceCredential(metadata, deviceId);
    } catch (e) {
      log(`device.${op} INVALID_CREDENTIAL ${e instanceof DeviceCredentialError ? e.code : "UNKNOWN"}`);
      return { status: "FAILED" };
    }
    const token = outcome.credential.token;
    if (stale(ep)) return skipped;
    await storeDeviceCredential(vault, token);
    if (stale(ep)) return skipped;
    await storeDeviceCredentialMeta(vault, {
      deviceId,
      expiresAt: metadata.expiresAt,
      lastRotatedAt: new Date(deps.clock.now()).toISOString(),
    });
    if (stale(ep)) return skipped;
    await handOff.set({ deviceId, token, expiresAt: metadata.expiresAt });
    return { status: op === "enroll" ? "ENROLLED" : "ROTATED" };
  }

  async function revoke(): Promise<EnrollmentResult> {
    try {
      try {
        await clearDeviceEnrollment(vault);
      } finally {
        // A vault failure must not prevent clearing the agent's in-memory credential.
        await handOff.clear();
      }
    } finally {
      // Cleanup failure must never turn an admin revoke into automatic enrollment.
      revokedThisSession = true;
    }
    return { status: "REVOKED" };
  }

  async function cleanLocal(): Promise<"OK" | "CLEANUP_FAILED"> {
    let result: "OK" | "CLEANUP_FAILED" = "OK";
    try {
      await clearDeviceEnrollment(vault);
    } catch {
      result = "CLEANUP_FAILED";
    } finally {
      // A vault failure must not prevent clearing the agent's in-memory credential.
      try {
        if ((await handOff.clear()) !== "OK") result = "CLEANUP_FAILED";
      } catch {
        result = "CLEANUP_FAILED";
      }
    }
    return result;
  }

  async function replaceDeviceId(ep: number): Promise<string | undefined> {
    if (stale(ep)) return undefined;
    await vault.delete(DEVICE_ID_KEY);
    if (stale(ep)) return undefined;
    return ensureDeviceId(vault, { firstLoginCompleted: true });
  }

  async function enroll(ep: number, initialId: string, conflictRetries = 1): Promise<EnrollmentResult> {
    if (stale(ep)) return skipped;
    const accessToken = await deps.getAccessToken();
    if (stale(ep)) return skipped;
    if (accessToken === undefined || accessToken === "") {
      log("device.enroll FAILED NO_ACCESS_TOKEN");
      return { status: "FAILED" };
    }
    let deviceId = initialId;
    for (let attempt = 0; attempt <= conflictRetries; attempt++) {
      if (stale(ep)) return skipped;
      const outcome = await backend.enroll({
        accessToken,
        body: {
          deviceId,
          hostname: bounded(deps.os.hostname(), HOSTNAME_MAX),
          osBuild: bounded(deps.os.release(), OS_BUILD_MAX),
          agentBuildHash: deps.agentBuildHash(),
          adapterLanes: [],
        },
      });
      if (stale(ep)) return skipped;
      switch (outcome.kind) {
        case "ok":
          return applyOk(ep, "enroll", deviceId, outcome);
        case "transient":
          return { status: "RETRY_LATER" };
        case "unauthorized":
          log("device.enroll FAILED UNAUTHORIZED");
          return { status: "FAILED" };
        case "other":
          log(`device.enroll FAILED ${logCode(outcome.code)}`);
          return { status: "FAILED" };
        case "conflict":
          if (outcome.code === "DEVICE_REVOKED") return revoke();
          if (outcome.code === "DEVICE_ID_CONFLICT" && attempt < conflictRetries) {
            const fresh = await replaceDeviceId(ep);
            if (stale(ep)) return skipped;
            if (fresh === undefined) return { status: "FAILED" };
            deviceId = fresh;
            continue;
          }
          log(`device.enroll FAILED ${outcome.code}`);
          return { status: "FAILED" };
      }
    }
    return { status: "FAILED" };
  }

  async function rotate(ep: number, deviceId: string, deviceCredential: string): Promise<EnrollmentResult> {
    if (stale(ep)) return skipped;
    const outcome = await backend.rotate({ deviceId, deviceCredential });
    if (stale(ep)) return skipped;
    switch (outcome.kind) {
      case "ok":
        return applyOk(ep, "rotate", deviceId, outcome);
      case "transient":
        return { status: "RETRY_LATER" };
      case "unauthorized":
        return expireAndEnroll(ep, deviceId);
      case "other":
        log(`device.rotate FAILED ${logCode(outcome.code)}`);
        return { status: "FAILED" };
      case "conflict":
        if (outcome.code === "DEVICE_REVOKED") return revoke();
        if (outcome.code === "DEVICE_EXPIRED") return expireAndEnroll(ep, deviceId);
        if (outcome.code === "DEVICE_ID_CONFLICT") {
          const fresh = await replaceDeviceId(ep);
          if (stale(ep)) return skipped;
          if (fresh === undefined) return { status: "FAILED" };
          // Rotation consumed the initial attempt; a second conflict must stop.
          return enroll(ep, fresh, 0);
        }
        log(`device.rotate FAILED ${outcome.code}`);
        return { status: "FAILED" };
    }
  }

  async function expireAndEnroll(ep: number, deviceId: string): Promise<EnrollmentResult> {
    if (stale(ep)) return skipped;
    await clearDeviceCredential(vault);
    return enroll(ep, deviceId);
  }

  async function run(agentOnlineSince: number | undefined): Promise<EnrollmentResult> {
    if (revokedThisSession) return skipped;
    const ep = epoch;
    const deviceId = await ensureDeviceId(vault, { firstLoginCompleted: true });
    if (stale(ep)) return skipped;
    if (deviceId === undefined) return { status: "FAILED" };
    const token = await loadDeviceCredential(vault);
    if (stale(ep)) return skipped;
    const meta = await loadDeviceCredentialMeta(vault);
    if (stale(ep)) return skipped;
    if (token === undefined || meta === undefined || meta.deviceId !== deviceId) return enroll(ep, deviceId);
    const now = deps.clock.now();
    const decision = rotationDecision({
      now,
      lastRotatedAt: Date.parse(meta.lastRotatedAt),
      agentOnlineSince,
      expiresAt: Date.parse(meta.expiresAt),
      mainRequested: false,
    });
    if (decision === "CREDENTIAL_EXPIRED") return enroll(ep, deviceId);
    if (decision === "ROTATE") return rotate(ep, deviceId, token);
    if (stale(ep)) return skipped;
    await handOff.set({ deviceId, token, expiresAt: meta.expiresAt });
    return { status: "HANDED_OFF" };
  }

  return {
    check({ agentOnlineSince }) {
      if (inFlight !== undefined) return inFlight;
      const p = (async () => {
        // Serialize behind any pending this-device cleanup; run reads session state only afterwards.
        while (cleanup !== undefined) await cleanup.catch(() => {});
        return run(agentOnlineSince);
      })().catch(() => {
        // Port exceptions may echo a bearer or credential. Do not retain their cause.
        throw new Error("Device enrollment check failed");
      }).finally(() => {
        inFlight = undefined;
      });
      inFlight = p;
      return p;
    },
    resetSession() {
      revokedThisSession = false;
    },
    revokeLocal() {
      revokedThisSession = true;
      epoch += 1;
      const earlierCheck = inFlight;
      const earlierCleanup = cleanup;
      const p = (async () => {
        // An earlier cleanup already drains the active check. Any newer check may
        // be waiting on cleanup itself, so awaiting it here would form a cycle.
        if (earlierCleanup !== undefined) await earlierCleanup.catch(() => {});
        else if (earlierCheck !== undefined) await earlierCheck.catch(() => {});
        return cleanLocal();
      })();
      cleanup = p;
      void p.then(() => {
        if (cleanup === p) cleanup = undefined;
      });
      return p;
    },
  };
}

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
  handOff: { set(cred: HandOffCredential): void | Promise<void>; clear(): void | Promise<void> };
  log(line: string): void;
}

export type EnrollmentResult =
  | { status: "ENROLLED" | "ROTATED" | "HANDED_OFF" | "RETRY_LATER" | "FAILED" | "REVOKED" }
  | { status: "SKIPPED"; reason: "REVOKED_THIS_SESSION" };

export interface DeviceEnrollment {
  check(input: { agentOnlineSince: number | undefined }): Promise<EnrollmentResult>;
  resetSession(): void;
}

const HOSTNAME_MAX = 255;
const OS_BUILD_MAX = 128;

const bounded = (value: string, max: number): string => (value.length === 0 ? "unknown" : value.slice(0, max));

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

  async function applyOk(op: "enroll" | "rotate", deviceId: string, outcome: Extract<DeviceCallOutcome, { kind: "ok" }>): Promise<EnrollmentResult> {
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
    await storeDeviceCredential(vault, token);
    await storeDeviceCredentialMeta(vault, {
      deviceId,
      expiresAt: metadata.expiresAt,
      lastRotatedAt: new Date(deps.clock.now()).toISOString(),
    });
    await handOff.set({ deviceId, token, expiresAt: metadata.expiresAt });
    return { status: op === "enroll" ? "ENROLLED" : "ROTATED" };
  }

  async function revoke(): Promise<EnrollmentResult> {
    await clearDeviceEnrollment(vault);
    await handOff.clear();
    revokedThisSession = true;
    return { status: "REVOKED" };
  }

  async function enroll(initialId: string): Promise<EnrollmentResult> {
    const accessToken = await deps.getAccessToken();
    if (accessToken === undefined || accessToken === "") {
      log("device.enroll FAILED NO_ACCESS_TOKEN");
      return { status: "FAILED" };
    }
    let deviceId = initialId;
    for (let attempt = 0; attempt < 2; attempt++) {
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
      switch (outcome.kind) {
        case "ok":
          return applyOk("enroll", deviceId, outcome);
        case "transient":
          return { status: "RETRY_LATER" };
        case "unauthorized":
          log("device.enroll FAILED UNAUTHORIZED");
          return { status: "FAILED" };
        case "other":
          log(`device.enroll FAILED ${outcome.code ?? "UNKNOWN"}`);
          return { status: "FAILED" };
        case "conflict":
          if (outcome.code === "DEVICE_REVOKED") return revoke();
          if (outcome.code === "DEVICE_ID_CONFLICT" && attempt === 0) {
            await vault.delete(DEVICE_ID_KEY);
            const fresh = await ensureDeviceId(vault, { firstLoginCompleted: true });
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

  async function rotate(deviceId: string, deviceCredential: string): Promise<EnrollmentResult> {
    const outcome = await backend.rotate({ deviceId, deviceCredential });
    switch (outcome.kind) {
      case "ok":
        return applyOk("rotate", deviceId, outcome);
      case "transient":
        return { status: "RETRY_LATER" };
      case "unauthorized":
        return expireAndEnroll(deviceId);
      case "other":
        log(`device.rotate FAILED ${outcome.code ?? "UNKNOWN"}`);
        return { status: "FAILED" };
      case "conflict":
        if (outcome.code === "DEVICE_REVOKED") return revoke();
        if (outcome.code === "DEVICE_EXPIRED") return expireAndEnroll(deviceId);
        log(`device.rotate FAILED ${outcome.code}`);
        return { status: "FAILED" };
    }
  }

  async function expireAndEnroll(deviceId: string): Promise<EnrollmentResult> {
    await clearDeviceCredential(vault);
    return enroll(deviceId);
  }

  async function run(agentOnlineSince: number | undefined): Promise<EnrollmentResult> {
    if (revokedThisSession) return { status: "SKIPPED", reason: "REVOKED_THIS_SESSION" };
    const deviceId = await ensureDeviceId(vault, { firstLoginCompleted: true });
    if (deviceId === undefined) return { status: "FAILED" };
    const token = await loadDeviceCredential(vault);
    const meta = await loadDeviceCredentialMeta(vault);
    if (token === undefined || meta === undefined || meta.deviceId !== deviceId) return enroll(deviceId);
    const now = deps.clock.now();
    const decision = rotationDecision({
      now,
      lastRotatedAt: Date.parse(meta.lastRotatedAt),
      agentOnlineSince,
      expiresAt: Date.parse(meta.expiresAt),
      mainRequested: false,
    });
    if (decision === "CREDENTIAL_EXPIRED") return enroll(deviceId);
    if (decision === "ROTATE") return rotate(deviceId, token);
    await handOff.set({ deviceId, token, expiresAt: meta.expiresAt });
    return { status: "HANDED_OFF" };
  }

  return {
    check({ agentOnlineSince }) {
      if (inFlight !== undefined) return inFlight;
      const p = run(agentOnlineSince).finally(() => {
        inFlight = undefined;
      });
      inFlight = p;
      return p;
    },
    resetSession() {
      revokedThisSession = false;
    },
  };
}

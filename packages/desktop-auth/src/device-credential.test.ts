import { describe, expect, it } from "vitest";
import {
  DEVICE_CREDENTIAL_KEY,
  DeviceCredentialError,
  ensureDeviceId,
  getDeviceId,
  rotationDecision,
  storeDeviceCredential,
  validateDeviceCredential,
} from "./device-credential.js";
import { REDACTED, redactAuthSecrets } from "./redact.js";
import { InMemoryCredentialVault } from "./session-store.js";

const H = 60 * 60 * 1000;
const ID = "00000000-0000-4000-8000-0000000000d1";
const meta = { audience: "mach-agent", scope: `device:${ID}`, capabilities: ["model.read"], expiresAt: "2026-01-31T00:00:00Z" };

describe("ensureDeviceId", () => {
  it("creates no id before first login", async () => {
    const vault = new InMemoryCredentialVault();
    expect(await ensureDeviceId(vault, { firstLoginCompleted: false })).toBeUndefined();
    expect(await getDeviceId(vault)).toBeUndefined();
  });

  it("is idempotent after login", async () => {
    const vault = new InMemoryCredentialVault();
    const a = await ensureDeviceId(vault, { firstLoginCompleted: true });
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await ensureDeviceId(vault, { firstLoginCompleted: true })).toBe(a);
    expect(await ensureDeviceId(vault, { firstLoginCompleted: false })).toBe(a);
  });
});

describe("validateDeviceCredential", () => {
  it("accepts a matching credential", () => {
    expect(() => validateDeviceCredential(meta, ID)).not.toThrow();
  });

  it("rejects mach-desktop audience with a typed error", () => {
    try {
      validateDeviceCredential({ ...meta, audience: "mach-desktop" }, ID);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(DeviceCredentialError);
      expect((e as DeviceCredentialError).code).toBe("AUDIENCE_MISMATCH");
    }
  });

  it("rejects a wrong device scope", () => {
    expect(() => validateDeviceCredential({ ...meta, scope: "device:other" }, ID)).toThrow(
      expect.objectContaining({ code: "SCOPE_MISMATCH" }),
    );
  });
});

describe("rotationDecision", () => {
  const base = { now: 100 * H, lastRotatedAt: 0, agentOnlineSince: 0, expiresAt: 1000 * H, mainRequested: false };

  it("is NONE at exactly 24h online", () => {
    expect(rotationDecision({ ...base, now: 24 * H })).toBe("NONE");
  });
  it("ROTATE at 24h + 1ms online", () => {
    expect(rotationDecision({ ...base, now: 24 * H + 1 })).toBe("ROTATE");
  });
  it("measures online time from the last rotation", () => {
    expect(rotationDecision({ ...base, now: 30 * H, lastRotatedAt: 10 * H })).toBe("NONE");
  });
  it("is NONE when the agent is offline", () => {
    expect(rotationDecision({ ...base, agentOnlineSince: undefined })).toBe("NONE");
  });
  it("ROTATE immediately when main requests", () => {
    expect(rotationDecision({ ...base, now: 1, mainRequested: true })).toBe("ROTATE");
  });
  it("CREDENTIAL_EXPIRED at and after expiresAt", () => {
    expect(rotationDecision({ ...base, now: 1000 * H - 1 })).toBe("ROTATE");
    expect(rotationDecision({ ...base, now: 1000 * H })).toBe("CREDENTIAL_EXPIRED");
    expect(rotationDecision({ ...base, now: 1001 * H, mainRequested: true })).toBe("CREDENTIAL_EXPIRED");
  });
  it("CREDENTIAL_EXPIRED when expiresAt is unparseable", () => {
    expect(rotationDecision({ ...base, expiresAt: Date.parse("not-a-date") })).toBe("CREDENTIAL_EXPIRED");
  });
  it("honours a custom policy", () => {
    const policy = { rotateAfterOnlineMs: 1000 };
    expect(rotationDecision({ ...base, now: 1001 }, policy)).toBe("ROTATE");
  });
});

describe("credential secrecy", () => {
  it("stores the value in its own vault entry", async () => {
    const vault = new InMemoryCredentialVault();
    await storeDeviceCredential(vault, "s3cret-value");
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBe("s3cret-value");
  });

  it("redacts the credential from log output", () => {
    const out = JSON.stringify(redactAuthSecrets({ credential: { token: "s3cret-value" }, scope: `device:${ID}` }));
    expect(out).not.toContain("s3cret-value");
    expect(out).toContain(REDACTED);
    expect(JSON.stringify(redactAuthSecrets({ token: "s3cret-value" }))).not.toContain("s3cret-value");
  });

  it("keeps the value out of error messages", () => {
    expect(() => validateDeviceCredential({ ...meta, audience: "s3cret-value" }, ID)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("s3cret-value") }),
    );
  });
});

import { describe, expect, it } from "vitest";
import {
  DEVICE_CREDENTIAL_KEY,
  DEVICE_CREDENTIAL_META_KEY,
  DEVICE_ID_KEY,
  DeviceCredentialError,
  clearDeviceCredential,
  clearDeviceEnrollment,
  ensureDeviceId,
  getDeviceId,
  loadDeviceCredentialMeta,
  rotationDecision,
  storeDeviceCredential,
  storeDeviceCredentialMeta,
  validateDeviceCredential,
} from "./device-credential.js";
import { REDACTED, redactAuthSecrets } from "./redact.js";
import { InMemoryCredentialVault, type CredentialVault } from "./session-store.js";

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

describe("device credential meta", () => {
  const stored = { deviceId: ID, expiresAt: "2026-02-01T00:00:00Z", lastRotatedAt: "2026-01-01T00:00:00Z" };

  it("round-trips and drops extra keys without leaking the token", async () => {
    const vault = new InMemoryCredentialVault();
    const withToken = { ...stored, token: "s3cret-token" };
    await storeDeviceCredentialMeta(vault, withToken);
    expect(await vault.get(DEVICE_CREDENTIAL_META_KEY)).not.toContain("s3cret-token");
    expect(await loadDeviceCredentialMeta(vault)).toEqual(stored);
  });

  it.each([
    ["missing", undefined],
    ["not json", "not json"],
    ["null", "null"],
    ["array", "[]"],
    ["missing lastRotatedAt", JSON.stringify({ deviceId: ID, expiresAt: stored.expiresAt })],
    ["non-uuid deviceId", JSON.stringify({ ...stored, deviceId: "abc" })],
    ["bad expiresAt", JSON.stringify({ ...stored, expiresAt: "yesterday" })],
    ["bad lastRotatedAt", JSON.stringify({ ...stored, lastRotatedAt: "yesterday" })],
  ])("loads undefined for %s", async (_name, raw) => {
    const vault = new InMemoryCredentialVault();
    if (raw !== undefined) await vault.set(DEVICE_CREDENTIAL_META_KEY, raw);
    expect(await loadDeviceCredentialMeta(vault)).toBeUndefined();
  });

  async function seeded(): Promise<InMemoryCredentialVault> {
    const vault = new InMemoryCredentialVault();
    await vault.set(DEVICE_ID_KEY, ID);
    await storeDeviceCredential(vault, "tok");
    await storeDeviceCredentialMeta(vault, stored);
    return vault;
  }

  it("clearDeviceEnrollment removes all three keys", async () => {
    const vault = await seeded();
    await clearDeviceEnrollment(vault);
    for (const k of [DEVICE_ID_KEY, DEVICE_CREDENTIAL_KEY, DEVICE_CREDENTIAL_META_KEY]) {
      expect(await vault.get(k)).toBeUndefined();
    }
  });

  it("clearDeviceEnrollment attempts every delete and rethrows the first error", async () => {
    const inner = await seeded();
    const failure = new Error("boom");
    const vault: CredentialVault = {
      get: (k) => inner.get(k),
      set: (k, v) => inner.set(k, v),
      delete: (k) => (k === DEVICE_ID_KEY ? Promise.reject(failure) : inner.delete(k)),
    };
    await expect(clearDeviceEnrollment(vault)).rejects.toBe(failure);
    expect(await inner.get(DEVICE_CREDENTIAL_KEY)).toBeUndefined();
    expect(await inner.get(DEVICE_CREDENTIAL_META_KEY)).toBeUndefined();
  });

  it("clearDeviceEnrollment still attempts later deletes when a vault throws synchronously", async () => {
    const inner = await seeded();
    const first = new Error("first");
    const vault: CredentialVault = {
      get: (k) => inner.get(k),
      set: (k, v) => inner.set(k, v),
      delete: (k) => {
        if (k === DEVICE_ID_KEY) throw first;
        if (k === DEVICE_CREDENTIAL_KEY) return Promise.reject(new Error("second"));
        return inner.delete(k);
      },
    };
    await expect(clearDeviceEnrollment(vault)).rejects.toBe(first);
    expect(await inner.get(DEVICE_CREDENTIAL_META_KEY)).toBeUndefined();
  });

  it("clearDeviceCredential keeps the device id", async () => {
    const vault = await seeded();
    await clearDeviceCredential(vault);
    expect(await vault.get(DEVICE_ID_KEY)).toBe(ID);
    expect(await vault.get(DEVICE_CREDENTIAL_KEY)).toBeUndefined();
    expect(await vault.get(DEVICE_CREDENTIAL_META_KEY)).toBeUndefined();
  });
});

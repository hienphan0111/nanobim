import { describe, expect, it } from "vitest";
import { validate } from "@mach-bim/contracts";
import { buildBootstrap } from "./bootstrap.js";
import type { BuildBootstrapInput } from "./bootstrap.js";
import { SIGNED_OUT_METHODS } from "./capabilities.js";
import type { CapabilityPolicy } from "./capabilities.js";

const SESSION = "6f1b1e0c-3c4d-4a5e-8f6a-1b2c3d4e5f60";
const USER = "0b9c7a4e-1d2f-4c3b-9a8e-7d6c5b4a3f21";

const policy = (over: Partial<CapabilityPolicy> = {}): CapabilityPolicy => ({
  enabledPhases: new Set(["P1"]),
  authState: "SIGNED_IN",
  userCapabilities: new Set(),
  ...over,
});
const build = (p: CapabilityPolicy, userId: string | null = USER) =>
  buildBootstrap({ rendererSessionId: SESSION, policy: p, userId, agentState: "READY" });

describe("buildBootstrap", () => {
  it("yields only signed-out methods and null userId when signed out", () => {
    const b = build(policy({ authState: "SIGNED_OUT" }), null);
    expect(b.userId).toBeNull();
    expect(b.authState).toBe("SIGNED_OUT");
    expect(new Set(b.enabledMethods)).toEqual(SIGNED_OUT_METHODS);
  });

  it("validates a signed-in P1 bootstrap and sorts methods", () => {
    const b = build(policy());
    expect(validate("desktop-bootstrap", b)).toEqual({ ok: true });
    expect(b.userId).toBe(USER);
    expect(b.enabledMethods).toEqual([...b.enabledMethods].sort());
    expect(b.enabledMethods.length).toBeGreaterThan(SIGNED_OUT_METHODS.size);
  });

  it("keeps userId when EXPIRED", () => {
    expect(build(policy({ authState: "EXPIRED" })).userId).toBe(USER);
  });

  it.each(["SIGNED_OUT", "AUTHENTICATING"] as const)("coerces userId to null when %s", (authState) => {
    expect(build(policy({ authState })).userId).toBeNull();
  });

  it("emits no keys beyond the schema", () => {
    const input = {
      rendererSessionId: SESSION,
      policy: policy(),
      userId: USER,
      agentState: "READY",
      accessToken: "secret",
    } as Parameters<typeof buildBootstrap>[0];
    const b = buildBootstrap(input);
    expect(Object.keys(b).sort()).toEqual(
      ["agentBuildHash", "agentState", "authState", "bridgeVersion", "enabledMethods", "rendererSessionId", "specVersion", "userId"],
    );
  });

  it("throws when the output fails schema validation", () => {
    expect(() =>
      buildBootstrap({ rendererSessionId: "not-a-uuid", policy: policy(), userId: null, agentState: "READY" }),
    ).toThrow();
  });

  describe("agentBuildHash", () => {
    const HASH = "ab".repeat(32);
    const withHash = (agentState: BuildBootstrapInput["agentState"], agentBuildHash?: string | null) =>
      buildBootstrap({ rendererSessionId: SESSION, policy: policy(), userId: USER, agentState, agentBuildHash });

    it("emits a valid hash when READY", () => {
      const b = withHash("READY", HASH);
      expect(b.agentBuildHash).toBe(HASH);
      expect(validate("desktop-bootstrap", b)).toEqual({ ok: true });
    });

    it.each(["STARTING", "OFFLINE", "INCOMPATIBLE"] as const)("emits null when %s", (state) => {
      expect(withHash(state, HASH).agentBuildHash).toBeNull();
    });

    it.each([undefined, null])("emits null for a missing input (%s)", (v) => {
      expect(withHash("READY", v).agentBuildHash).toBeNull();
    });

    it.each(["AB".repeat(32), "ab".repeat(31) + "a", "ab".repeat(33), "zz".repeat(32), ""])(
      "coerces malformed %j to null without throwing",
      (bad) => {
        expect(withHash("READY", bad).agentBuildHash).toBeNull();
      },
    );
  });

  describe("settingsScopeIds", () => {
    const ids = { user: "11111111-1111-4111-8111-111111111111", tenant: "22222222-2222-4222-8222-222222222222" };
    const withIds = (p: CapabilityPolicy, settingsScopeIds: BuildBootstrapInput["settingsScopeIds"] = ids) =>
      buildBootstrap({ rendererSessionId: SESSION, policy: p, userId: USER, agentState: "READY", settingsScopeIds });

    it("copies the ids while SIGNED_IN", () => {
      const b = withIds(policy());
      expect(b.settingsScopeIds).toEqual(ids);
      expect(validate("desktop-bootstrap", b)).toEqual({ ok: true });
    });

    it.each(["SIGNED_OUT", "AUTHENTICATING", "EXPIRED"] as const)("omits the key when %s", (authState) => {
      expect("settingsScopeIds" in withIds(policy({ authState }))).toBe(false);
    });

    it("omits the key when no ids are given", () => {
      expect("settingsScopeIds" in build(policy())).toBe(false);
    });

    it("does not copy extra keys from the ids object", () => {
      const b = withIds(policy(), { ...ids, licenseToken: "secret" } as typeof ids);
      expect(b.settingsScopeIds).toEqual(ids);
      expect(JSON.stringify(b)).not.toContain("secret");
    });
  });
});

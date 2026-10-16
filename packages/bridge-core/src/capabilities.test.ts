import { describe, expect, it } from "vitest";
import { validate } from "@mach-bim/contracts";
import { BRIDGE_REGISTRY } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { computeEnabledMethods, isMethodEnabled } from "./capabilities.js";
import type { CapabilityPolicy } from "./capabilities.js";

const policy = (over: Partial<CapabilityPolicy> = {}): CapabilityPolicy => ({
  enabledPhases: new Set(["P1"]),
  authState: "SIGNED_IN",
  userCapabilities: new Set(),
  ...over,
});
const methodsOfPhase = (phase: string) =>
  (Object.keys(BRIDGE_REGISTRY) as BridgeMethod[]).filter((m) => BRIDGE_REGISTRY[m].phase === phase);

describe("isMethodEnabled", () => {
  it("allows P1 and denies P2 methods when only P1 is enabled", () => {
    expect(isMethodEnabled(methodsOfPhase("P1")[0]!, policy())).toEqual({ ok: true });
    expect(isMethodEnabled(methodsOfPhase("P2")[0]!, policy())).toEqual({
      ok: false,
      code: "CAPABILITY_NOT_ENABLED",
      statusCode: 403,
    });
  });

  it("never lets enabledMethods widen past the phase gate", () => {
    const p = policy({ enabledMethods: new Set<BridgeMethod>(["shared.executeChange"]) });
    expect(isMethodEnabled("shared.executeChange", p)).toMatchObject({ ok: false, code: "CAPABILITY_NOT_ENABLED" });
    expect(computeEnabledMethods(p)).not.toContain("shared.executeChange");
  });

  it("narrows to enabledMethods when given", () => {
    const [a, b] = methodsOfPhase("P1") as [BridgeMethod, BridgeMethod];
    const p = policy({ enabledMethods: new Set([a]) });
    expect(isMethodEnabled(a, p).ok).toBe(true);
    expect(isMethodEnabled(b, p).ok).toBe(false);
  });

  it("lets disabledMethods override phase enablement", () => {
    const m = methodsOfPhase("P1")[0]!;
    expect(isMethodEnabled(m, policy({ disabledMethods: new Set([m]) })).ok).toBe(false);
  });

  it("permits only the three bootstrap methods when not signed in", () => {
    const p = policy({
      authState: "SIGNED_OUT",
      enabledPhases: new Set(["P1", "P2", "P3", "P4", "P5"]),
    });
    expect(computeEnabledMethods(p)).toEqual(["auth.signIn", "desktop.bootstrap", "links.openExternal"]);
  });

  it("requires the user capability when one is mapped", () => {
    const m = methodsOfPhase("P1")[0]!;
    const requiredCapabilityFor = (x: BridgeMethod) => (x === m ? "cap.x" : null);
    expect(isMethodEnabled(m, policy({ requiredCapabilityFor })).ok).toBe(false);
    expect(isMethodEnabled(m, policy({ requiredCapabilityFor, userCapabilities: new Set(["cap.x"]) })).ok).toBe(true);
  });
});

describe("computeEnabledMethods", () => {
  it("is sorted, unique and valid for desktop-bootstrap enabledMethods", () => {
    const out = computeEnabledMethods(policy({ enabledPhases: new Set(["P1", "P2", "P3", "P4", "P5"]) }));
    expect(out).toEqual([...new Set(out)].sort());
    expect(out.length).toBeGreaterThan(0);
    const frame = {
      bridgeVersion: 1,
      rendererSessionId: "11111111-1111-4111-8111-111111111111",
      authState: "SIGNED_IN",
      userId: null,
      agentState: "READY",
      enabledMethods: out,
    };
    const res = validate("desktop-bootstrap", frame);
    const enabledErrors = res.ok ? [] : res.errors.filter((e) => e.path.includes("enabledMethods"));
    expect(enabledErrors).toEqual([]);
  });
});

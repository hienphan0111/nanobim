import { describe, expect, it } from "vitest";
import { MODULE_NOT_LICENSED, evaluateEntitlement, type EntitlementPolicyInput } from "./license.js";

const DAY = 24 * 60 * 60 * 1000;
const checked = new Date("2026-10-01T00:00:00Z");
const policy: EntitlementPolicyInput = {
  tenantId: "t1",
  state: "ACTIVE",
  modules: [
    { moduleId: "qto", enabled: true },
    { moduleId: "issues", enabled: false, reasonCode: "PLAN_LIMIT" },
  ],
  exp: "2027-01-01T00:00:00Z",
  checkedAt: checked.toISOString(),
};
const at = (days: number) => new Date(checked.getTime() + days * DAY);

describe("evaluateEntitlement", () => {
  it("is ACTIVE shortly after an online check, no recheck due", () => {
    const r = evaluateEntitlement(policy, at(0.5));
    expect(r.state).toBe("ACTIVE");
    expect(r.recheckDue).toBe(false);
  });

  it("day 13 is GRACE and allows mutations", () => {
    const r = evaluateEntitlement(policy, at(13));
    expect(r.state).toBe("GRACE");
    expect(r.allows.mutations).toBe(true);
    expect(r.allows.newJobs).toBe(true);
  });

  it("day 15 is EXPIRED: blocks new jobs/mutations, keeps read/export/reconcile", () => {
    const r = evaluateEntitlement(policy, at(15));
    expect(r.state).toBe("EXPIRED");
    expect(r.allows).toEqual({
      newJobs: false,
      mutations: false,
      readEvidence: true,
      export: true,
      reconcile: true,
    });
  });

  it("a token exp before day 14 wins over the grace window", () => {
    const r = evaluateEntitlement({ ...policy, exp: at(10).toISOString() }, at(11));
    expect(r.state).toBe("EXPIRED");
  });

  it("clock lagging checkedAt by under 5 s is tolerated", () => {
    const r = evaluateEntitlement(policy, new Date(checked.getTime() - 500));
    expect(r.state).toBe("ACTIVE");
    expect(evaluateEntitlement(policy, new Date(checked.getTime() - 5000)).state).toBe("ACTIVE");
    expect(evaluateEntitlement(policy, new Date(checked.getTime() - 5001)).state).toBe("EXPIRED");
  });

  it("clock rollback before checkedAt is EXPIRED", () => {
    const r = evaluateEntitlement(policy, at(-1));
    expect(r.state).toBe("EXPIRED");
    expect(r.allows.mutations).toBe(false);
  });

  it("unparseable expiry fails closed", () => {
    expect(evaluateEntitlement({ ...policy, exp: "garbage" }, at(1)).state).toBe("EXPIRED");
  });

  it("server NO_SEAT blocks like EXPIRED", () => {
    const r = evaluateEntitlement({ ...policy, state: "NO_SEAT" }, at(1));
    expect(r.state).toBe("NO_SEAT");
    expect(r.allows.newJobs).toBe(false);
    expect(r.allows.mutations).toBe(false);
    expect(r.allows.readEvidence && r.allows.export && r.allows.reconcile).toBe(true);
  });

  it("server-reported EXPIRED stays EXPIRED inside the grace window", () => {
    const r = evaluateEntitlement({ ...policy, state: "EXPIRED" }, at(0.5));
    expect(r.state).toBe("EXPIRED");
    expect(r.allows.mutations).toBe(false);
  });

  it("server-reported GRACE is not upgraded to ACTIVE right after a check", () => {
    const r = evaluateEntitlement({ ...policy, state: "GRACE" }, at(0.5));
    expect(r.state).toBe("GRACE");
    expect(r.allows.mutations).toBe(true);
  });

  it("recheckDue turns true only after more than 24h", () => {
    expect(evaluateEntitlement(policy, at(1)).recheckDue).toBe(false);
    expect(evaluateEntitlement(policy, new Date(at(1).getTime() + 1)).recheckDue).toBe(true);
  });

  it("grace and recheck periods are configurable", () => {
    const r = evaluateEntitlement(policy, at(4), { graceMs: 3 * DAY, recheckMs: 2 * DAY });
    expect(r.state).toBe("EXPIRED");
    expect(r.recheckDue).toBe(true);
  });

  it("carries server reasonCode for disabled modules and flags unknown ones", () => {
    const r = evaluateEntitlement(policy, at(1), { knownModules: ["qto", "worksheet"] });
    expect(r.modules["qto"]).toEqual({ enabled: true });
    expect(r.modules["issues"]).toEqual({ enabled: false, reason: "PLAN_LIMIT" });
    expect(r.modules["worksheet"]).toEqual({ enabled: false, reason: MODULE_NOT_LICENSED });
  });
});

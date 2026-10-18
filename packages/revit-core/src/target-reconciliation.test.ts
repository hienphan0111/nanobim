import { describe, expect, it } from "vitest";
import { confirmFocus, focusOutcome, planFocus } from "./target-reconciliation.js";
import type { ModelBinding, Reconciliation } from "./target-reconciliation.js";
import type { ConnectionSnapshot } from "./connection-store.js";

const ctx = {
  bindingId: "11111111-1111-4111-8111-111111111111",
  sessionId: "22222222-2222-4222-8222-222222222222",
  documentKey: "doc-1",
  epoch: 0,
  revitBuild: "24.0",
};
const connected: ConnectionSnapshot = {
  status: "CONNECTED",
  reason: null,
  lastCheckedAt: 1,
  contexts: [ctx],
};
const idle: ConnectionSnapshot = { ...connected, status: "IDLE", contexts: [] };
const sourceRef = { viewpointId: "33333333-3333-4333-8333-333333333333" };
const rec: Reconciliation = {
  old: { version: "1" },
  new: { version: "2" },
  mapping: { a: "b" },
  token: "tok",
};
const binding = (state: ModelBinding["state"]): ModelBinding => ({
  documentKey: "doc-1",
  displayName: "Tower.rvt",
  state,
});

describe("planFocus", () => {
  it("MATCHED + connected is READY with token", () => {
    const plan = planFocus({ binding: binding("MATCHED"), sourceRef, connection: connected, reconciliation: rec });
    expect(plan).toEqual({
      kind: "READY",
      focusRequest: { viewpointId: sourceRef.viewpointId, expectedContext: ctx, reconciliationToken: "tok" },
    });
  });
  it("not connected", () => {
    expect(planFocus({ binding: binding("MATCHED"), sourceRef, connection: idle, reconciliation: rec })).toEqual({
      kind: "NOT_CONNECTED",
    });
  });
  it.each(["CLOSED", "UNBOUND"] as const)("%s gives guidance without paths", (s) => {
    const plan = planFocus({ binding: binding(s), sourceRef, connection: connected, reconciliation: rec });
    expect(plan).toEqual({ kind: "OPEN_FILE_GUIDANCE", displayName: "Tower.rvt" });
  });
  it.each(["MISMATCH", "STALE"] as const)("%s needs confirmation; cancel sends nothing", (s) => {
    const plan = planFocus({ binding: binding(s), sourceRef, connection: connected, reconciliation: rec });
    expect(plan).toMatchObject({ kind: "NEEDS_CONFIRMATION", old: rec.old, new: rec.new, mapping: rec.mapping });
    expect(confirmFocus(plan, "CANCEL")).toBeNull();
    expect(confirmFocus(plan, "CONFIRM")?.reconciliationToken).toBe("tok");
  });
  it("STALE without mapping is AMBIGUOUS", () => {
    const plan = planFocus({
      binding: binding("STALE"),
      sourceRef,
      connection: connected,
      reconciliation: { ...rec, mapping: {} },
    });
    expect(plan.kind).toBe("AMBIGUOUS");
  });
  it("AMBIGUOUS binding", () => {
    expect(planFocus({ binding: binding("AMBIGUOUS"), sourceRef, connection: connected, reconciliation: rec }).kind).toBe("AMBIGUOUS");
  });
  it.each(["MATCHED", "MISMATCH", "STALE"] as const)("%s without token never READY/CONFIRM", (s) => {
    for (const reconciliation of [undefined, { ...rec, token: "" }]) {
      const plan = planFocus({ binding: binding(s), sourceRef, connection: connected, reconciliation });
      expect(["READY", "NEEDS_CONFIRMATION"]).not.toContain(plan.kind);
      expect(confirmFocus(plan, "CONFIRM")).toBeNull();
    }
  });
});

describe("focusOutcome", () => {
  const ok = {
    operationId: "44444444-4444-4444-8444-444444444444",
    state: "APPLIED",
    actualContext: ctx,
    actualViewUniqueId: "v",
    selectedUniqueIds: [],
    warnings: [],
  };
  it("APPLIED valid result succeeds", () => expect(focusOutcome(ok)).toBe("SUCCEEDED"));
  it("accepted-only response is PENDING", () => {
    expect(focusOutcome({ accepted: true })).toBe("PENDING");
    expect(focusOutcome({ ...ok, state: "ACCEPTED" })).toBe("PENDING");
    expect(focusOutcome({ ...ok, warnings: undefined })).toBe("PENDING");
    expect(focusOutcome(null)).toBe("PENDING");
  });
});

import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "vite";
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
  it.each(["MATCHED", "MISMATCH", "STALE"] as const)("%s does not pick an arbitrary session for a multi-open document", (state) => {
    const otherSession = { ...ctx, sessionId: "55555555-5555-4555-8555-555555555555" };
    for (const contexts of [[ctx, otherSession], [otherSession, ctx]]) {
      const plan = planFocus({ binding: binding(state), sourceRef, connection: { ...connected, contexts }, reconciliation: rec });
      expect(plan).toEqual({ kind: "AMBIGUOUS" });
      expect(confirmFocus(plan, "CONFIRM")).toBeNull();
    }
  });
  it("does not focus a different document when the binding has no connected context", () => {
    const plan = planFocus({ binding: { ...binding("MATCHED"), documentKey: "closed-doc" }, sourceRef, connection: connected, reconciliation: rec });
    expect(plan).toEqual({ kind: "NOT_CONNECTED" });
    expect(confirmFocus(plan, "CONFIRM")).toBeNull();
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
  it("runs through the public entry in a browser without Node or runtime code generation", async () => {
    const result = await build({
      configFile: false,
      logLevel: "silent",
      build: {
        write: false,
        target: "es2022",
        minify: false,
        lib: { entry: fileURLToPath(new URL("./index.ts", import.meta.url)), formats: ["iife"], name: "RevitCore" },
      },
    });
    const outputs = Array.isArray(result) ? result : [result];
    const code = outputs.flatMap((output) => {
      if (!("output" in output)) throw new Error("Expected a completed browser build");
      return output.output;
    }).map((chunk) => chunk.type === "chunk" ? chunk.code : "").join("\n");
    expect(runInNewContext(`${code}\n[RevitCore.focusOutcome(applied), RevitCore.focusOutcome({ accepted: true })]`,
      { applied: ok }, { contextCodeGeneration: { strings: false, wasm: false }, timeout: 5_000 },
    )).toEqual(["SUCCEEDED", "PENDING"]);
  });
  it("accepted-only response is PENDING", () => {
    expect(focusOutcome({ accepted: true })).toBe("PENDING");
    expect(focusOutcome({ ...ok, state: "ACCEPTED" })).toBe("PENDING");
    expect(focusOutcome({ ...ok, warnings: undefined })).toBe("PENDING");
    expect(focusOutcome(null)).toBe("PENDING");
  });
});

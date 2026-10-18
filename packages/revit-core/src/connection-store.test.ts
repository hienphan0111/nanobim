import { describe, expect, it, vi } from "vitest";
import { validate } from "@mach-bim/contracts";
import { createConnectionStore } from "./connection-store.js";
import type { ContextResult } from "./connection-store.js";

const HASH = "a".repeat(64);
const scope = { userId: "u1", projectId: "p1" };
const context = {
  bindingId: "11111111-1111-4111-8111-111111111111",
  sessionId: "22222222-2222-4222-8222-222222222222",
  documentKey: "doc-1",
  epoch: 0,
  revitBuild: "24.3.0.0",
};

function result(over: Partial<ContextResult> = {}): ContextResult {
  return {
    contractVersion: "2.1",
    state: "READY",
    contexts: [context],
    expectedAdapterBuildHash: HASH,
    adapterBuildHash: HASH,
    ...over,
  };
}

function make() {
  let t = 1000;
  return createConnectionStore({ now: () => t++ });
}

describe("connection store", () => {
  it("starts not connected", () => {
    const s = make().getSnapshot();
    expect(s.status).not.toBe("CONNECTED");
    expect(s.lastCheckedAt).toBeNull();
    expect(s.contexts).toEqual([]);
  });

  it("is CHECKING after beginCheck and CONNECTED only after a matching READY", () => {
    const store = make();
    const token = store.beginCheck(scope);
    expect(store.getSnapshot().status).toBe("CHECKING");
    expect(store.applyResult(token, result())).toBe(true);
    const s = store.getSnapshot();
    expect(s.status).toBe("CONNECTED");
    expect(s.reason).toBeNull();
    expect(s.lastCheckedAt).toBe(1000);
    expect(s.contexts).toEqual([context]);
  });

  it("stores contexts valid against common.json#/$defs/context", () => {
    const store = make();
    store.applyResult(store.beginCheck(scope), result());
    for (const c of store.getSnapshot().contexts) {
      expect(validate("common.json#/$defs/context", c).ok).toBe(true);
    }
  });

  it("drops results from an older token", () => {
    const store = make();
    const old = store.beginCheck(scope);
    const latest = store.beginCheck(scope);
    expect(store.applyResult(old, result())).toBe(false);
    expect(store.getSnapshot().status).toBe("CHECKING");
    expect(store.applyResult(latest, result())).toBe(true);
    expect(store.getSnapshot().status).toBe("CONNECTED");
  });

  it("drops results after the user or project changed", () => {
    for (const next of [{ userId: "u2", projectId: "p1" }, { userId: "u1", projectId: "p2" }]) {
      const store = make();
      const token = store.beginCheck(scope);
      store.setScope(next);
      const before = store.getSnapshot();
      expect(store.applyResult(token, result())).toBe(false);
      expect(store.getSnapshot()).toBe(before);
      expect(before.status).not.toBe("CONNECTED");
    }
  });

  it("keeps state when setScope is called with the same scope", () => {
    const store = make();
    store.applyResult(store.beginCheck(scope), result());
    store.setScope({ ...scope });
    expect(store.getSnapshot().status).toBe("CONNECTED");
  });

  it.each([{ userId: "u2", projectId: "p1" }, { userId: "u1", projectId: "p2" }])(
    "clears the previous scope when beginCheck switches to %j",
    (next) => {
      const store = make();
      const old = store.beginCheck(scope);
      store.applyResult(old, result());
      const listener = vi.fn();
      store.subscribe(listener);
      const latest = store.beginCheck(next);
      const checking = store.getSnapshot();
      expect(checking).toEqual({
        status: "CHECKING",
        reason: null,
        lastCheckedAt: null,
        contexts: [],
      });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(store.applyResult(old, result())).toBe(false);
      expect(store.getSnapshot()).toBe(checking);
      expect(store.applyResult(latest, result())).toBe(true);
    },
  );

  it("returns its own token when a subscriber starts another check", () => {
    const store = make();
    let nestedToken = 0;
    const unsubscribe = store.subscribe(() => {
      unsubscribe();
      nestedToken = store.beginCheck({ userId: "u2", projectId: "p2" });
    });
    const firstToken = store.beginCheck(scope);
    expect(firstToken).toBeLessThan(nestedToken);
    const checking = store.getSnapshot();
    expect(store.applyResult(firstToken, result())).toBe(false);
    expect(store.getSnapshot()).toBe(checking);
    expect(store.applyResult(nestedToken, result())).toBe(true);
  });

  it("clear resets everything and drops pending results", () => {
    const store = make();
    store.applyResult(store.beginCheck(scope), result());
    const token = store.beginCheck(scope);
    store.clear();
    const s = store.getSnapshot();
    expect(s.status).not.toBe("CONNECTED");
    expect(s.lastCheckedAt).toBeNull();
    expect(s.contexts).toEqual([]);
    expect(store.applyResult(token, result())).toBe(false);
  });

  it("notifies subscribers until they unsubscribe", () => {
    const store = make();
    const a = vi.fn();
    const b = vi.fn();
    store.subscribe(a);
    const unsubscribe = store.subscribe(b);
    store.beginCheck(scope);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.clear();
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it.each(["NO_REVIT", "BUSY", "UNSUPPORTED", "RESTART_REVIT_REQUIRED"] as const)(
    "maps state %s to its reason",
    (state) => {
      const store = make();
      store.applyResult(store.beginCheck(scope), result({ state, contexts: [] }));
      const s = store.getSnapshot();
      expect(s.status).toBe("DISCONNECTED");
      expect(s.reason).toBe(state);
      expect(s.lastCheckedAt).not.toBeNull();
    },
  );

  it("maps a build hash mismatch to BUILD_MISMATCH", () => {
    for (const adapterBuildHash of ["b".repeat(64), null]) {
      const store = make();
      store.applyResult(store.beginCheck(scope), result({ adapterBuildHash }));
      expect(store.getSnapshot()).toMatchObject({
        status: "DISCONNECTED",
        reason: "BUILD_MISMATCH",
        contexts: [],
      });
    }
  });

  it("surfaces handshake RESTART_REVIT_REQUIRED even when hashes match", () => {
    const store = make();
    store.applyResult(
      store.beginCheck(scope),
      result({ state: "RESTART_REVIT_REQUIRED", adapterBuildHash: HASH }),
    );
    expect(store.getSnapshot().reason).toBe("RESTART_REVIT_REQUIRED");
  });

  it("rejects a non-2.1 contract version", () => {
    const store = make();
    store.applyResult(store.beginCheck(scope), result({ contractVersion: "2.0" }));
    expect(store.getSnapshot().status).toBe("DISCONNECTED");
  });
});

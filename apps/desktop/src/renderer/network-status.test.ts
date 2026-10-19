import { describe, expect, it, vi } from "vitest";
import { evaluateAction } from "@mach-bim/offline-core";
import { NetworkStatusStore } from "./network-status.js";
import { fakeSource } from "./network-status.test-helpers.js";

describe("NetworkStatusStore", () => {
  it("starts from isOnline() and notifies once per change", () => {
    const f = fakeSource(false);
    const store = new NetworkStatusStore(f.source);
    expect(store.getState().online).toBe(false);
    const l = vi.fn();
    store.subscribe(l);
    f.fire("online");
    expect(store.getState().online).toBe(true);
    f.fire("online");
    expect(l).toHaveBeenCalledTimes(1);
    f.fire("offline");
    f.fire("offline");
    expect(l).toHaveBeenCalledTimes(2);
    expect(store.getState().online).toBe(false);
  });

  it("dispose removes both listeners and ignores later events", () => {
    const f = fakeSource(true);
    const store = new NetworkStatusStore(f.source);
    const l = vi.fn();
    store.subscribe(l);
    expect(f.count()).toBe(2);
    store.dispose();
    expect(f.count()).toBe(0);
    f.fire("offline");
    expect(l).not.toHaveBeenCalled();
    expect(store.getState().online).toBe(true);
  });

  it("builds the OfflineState for evaluateAction", () => {
    const f = fakeSource(false);
    const store = new NetworkStatusStore(f.source);
    expect(evaluateAction("ISSUE_MUTATION", store.offlineState("SIGNED_IN")).allowed).toBe(false);
    f.fire("online");
    expect(evaluateAction("ISSUE_MUTATION", store.offlineState("SIGNED_IN")).allowed).toBe(true);
    expect(evaluateAction("ISSUE_MUTATION", store.offlineState("EXPIRED")).banner).toBe("SIGN_IN_REQUIRED");
    expect(store.offlineState("SIGNED_IN")).toMatchObject({
      tokenValid: true,
      cacheWithinTtl: false,
      policyAllowsCache: false,
      localSessionValid: false,
      draftAcked: false,
    });
  });
});

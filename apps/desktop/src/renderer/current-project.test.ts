import { describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "./current-project.js";

const P = { projectId: "p-1", code: "PRJ", name: "Project", timezone: "Asia/Ho_Chi_Minh" };

function auth(initial: string) {
  let authState = initial;
  const ls = new Set<() => void>();
  return {
    getState: () => ({ bootstrap: { authState } }),
    subscribe: (l: () => void) => (ls.add(l), () => ls.delete(l)),
    set(s: string) {
      authState = s;
      ls.forEach((l) => l());
    },
  };
}

describe("CurrentProjectStore", () => {
  it("starts empty and notifies on select and clear", () => {
    const store = new CurrentProjectStore();
    const l = vi.fn();
    store.subscribe(l);
    expect(store.getState()).toBeNull();
    store.select(P);
    expect(store.getState()).toEqual(P);
    expect(l).toHaveBeenCalledTimes(1);
    store.clear();
    expect(store.getState()).toBeNull();
    expect(l).toHaveBeenCalledTimes(2);
  });

  it("does not notify when clearing an empty store and stops after unsubscribe", () => {
    const store = new CurrentProjectStore();
    const l = vi.fn();
    const off = store.subscribe(l);
    store.clear();
    expect(l).not.toHaveBeenCalled();
    off();
    store.select(P);
    expect(l).not.toHaveBeenCalled();
  });

  it("clears when auth leaves SIGNED_IN", () => {
    const store = new CurrentProjectStore();
    const a = auth("SIGNED_IN");
    store.clearOnSignOut(a);
    store.select(P);
    a.set("SIGNED_IN");
    expect(store.getState()).toEqual(P);
    a.set("EXPIRED");
    expect(store.getState()).toBeNull();
  });

  it("stops following auth after unsubscribe", () => {
    const store = new CurrentProjectStore();
    const a = auth("SIGNED_IN");
    store.clearOnSignOut(a)();
    store.select(P);
    a.set("SIGNED_OUT");
    expect(store.getState()).toEqual(P);
  });
});

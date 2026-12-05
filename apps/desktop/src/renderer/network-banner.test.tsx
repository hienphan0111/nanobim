// @vitest-environment jsdom
import { act, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ready } from "./App.js";
import type { Bootstrap } from "./auth-controller.js";
import type { OfflineDecision } from "./network-status.js";
import { pageRegistry, type PageProps } from "./pages/registry.js";
import { fakeSource } from "./network-status.test-helpers.js";

const boot = (authState: Bootstrap["authState"]): Bootstrap => ({
  bridgeVersion: 1,
  specVersion: "2.2",
  rendererSessionId: "s",
  authState,
  userId: authState === "SIGNED_IN" ? "u" : null,
  agentState: "OFFLINE", agentBuildHash: null,
  enabledMethods: [],
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("machBim", {
    shared: { getNotifications: vi.fn(() => new Promise(() => {})), getCurrentUser: vi.fn(() => new Promise(() => {})) },
    events: { subscribe: vi.fn(() => () => {}) },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  container.remove();
  vi.unstubAllGlobals();
});

const mount = (authState: Bootstrap["authState"], source: ReturnType<typeof fakeSource>["source"]) =>
  act(async () => {
    root.render(
      <StrictMode>
        <Ready initial={boot(authState)} route="qto" networkSource={source} />
      </StrictMode>,
    );
  });

describe("offline banner", () => {
  it("shows and hides while signed in, and cleans up listeners on unmount", async () => {
    const f = fakeSource(true);
    await mount("SIGNED_IN", f.source);
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(f.count()).toBe(2);
    await act(async () => f.fire("offline"));
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Mất kết nối mạng");
    await act(async () => f.fire("online"));
    expect(container.querySelector('[role="status"]')).toBeNull();
    await act(async () => root.unmount());
    expect(f.count()).toBe(0);
  });

  it("shows nothing when signed out", async () => {
    const f = fakeSource(false);
    await mount("SIGNED_OUT", f.source);
    expect(container.querySelector('[role="status"]')).toBeNull();
    await act(async () => root.unmount());
    expect(f.count()).toBe(0);
  });

  it("mounts the page once and threads a live offlineDecision to it", async () => {
    const mounts = vi.fn();
    let decision: OfflineDecision | undefined;
    pageRegistry.qto = ({ offlineDecision }: PageProps) => {
      useEffect(() => mounts(), []);
      decision = offlineDecision;
      return null;
    };
    try {
      const f = fakeSource(true);
      await act(async () => root.render(<Ready initial={boot("SIGNED_IN")} route="qto" networkSource={f.source} />));
      expect(mounts).toHaveBeenCalledTimes(1);
      expect(decision?.("ISSUE_MUTATION").allowed).toBe(true);
      await act(async () => f.fire("offline"));
      expect(mounts).toHaveBeenCalledTimes(1);
      expect(decision?.("ISSUE_MUTATION").allowed).toBe(false);
      await act(async () => root.unmount());
    } finally {
      delete pageRegistry.qto;
    }
  });
});

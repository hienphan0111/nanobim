// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Ready } from "./App.js";
import type { Bootstrap } from "./auth-controller.js";

const USER = "11111111-1111-4111-8111-111111111111";
const TENANT = "22222222-2222-4222-8222-222222222222";
const bootstrap = (over: Partial<Bootstrap>): Bootstrap =>
  ({
    bridgeVersion: 1, specVersion: "2.2", rendererSessionId: "s", authState: "SIGNED_IN", userId: "u-1",
    agentState: "OFFLINE", agentBuildHash: null, enabledMethods: [], ...over,
  });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-density");
});

describe("Ready appearance wiring", () => {
  it("loads appearance once under StrictMode and reverts it on sign-out", async () => {
    const withScope = bootstrap({ settingsScopeIds: { user: USER, tenant: TENANT } });
    const result = {
      scopeId: USER, revision: 1, effectiveHash: "a".repeat(64), credentialRefs: [],
      values: [
        { key: "ui.theme", value: "dark", origin: "USER" },
        { key: "ui.density", value: "COMPACT", origin: "USER" },
      ],
    };
    const getSettings = vi.fn().mockResolvedValue({ ok: true, statusCode: 200, result, etag: 'W/"e"' });
    const events = { subscribe: vi.fn(() => new Promise(() => undefined)), resync: vi.fn(), disposeAll: vi.fn() };
    vi.stubGlobal("window", Object.assign(window, {
      machBim: {
        auth: { signIn: vi.fn(), signOut: vi.fn().mockResolvedValue({ ok: true, statusCode: 200, result: bootstrap({ authState: "SIGNED_OUT", userId: null }) }) },
        desktop: { bootstrap: vi.fn().mockResolvedValue({ ok: true, statusCode: 200, result: withScope }) },
        shared: {
          getSettings,
          getCurrentUser: vi.fn().mockResolvedValue({ error: { code: "X" } }),
          getEntitlements: vi.fn().mockResolvedValue({ error: { code: "X" } }),
          listNotifications: vi.fn().mockResolvedValue({ error: { code: "X" } }),
        },
        events,
      },
    }));
    window.location.hash = "#/qto";
    await act(async () => root.render(
      <StrictMode>
        <Ready initial={withScope} route="qto" networkSource={{ isOnline: () => true, addListener: () => () => undefined }} />
      </StrictMode>,
    ));
    await flush();
    const el = document.documentElement;
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(el.dataset.theme).toBe("dark");
    expect(el.dataset.density).toBe("compact");

    const signOut = [...container.querySelectorAll("button")].find((b) => b.textContent === "Đăng xuất");
    await act(async () => signOut?.click());
    await flush();
    expect(el.dataset.density).toBe("comfortable");
    expect(el.hasAttribute("data-theme")).toBe(false);
  });
});

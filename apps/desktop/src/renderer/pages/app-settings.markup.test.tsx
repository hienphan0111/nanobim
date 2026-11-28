// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import example from "../../../../../docs/prd/contracts/examples/entitlement-summary.json";
import { PreferencesStore } from "../preferences-store.js";
import { pageRegistry, type PageProps } from "./registry.js";

const TENANT = "00000000-0000-4000-8000-000000000201";
const USER = "00000000-0000-4000-8000-000000000999";
const settings = (scopeId: string, values: Record<string, string | number | boolean>) => ({
  scopeId,
  revision: 1,
  effectiveHash: "a".repeat(64),
  values: Object.entries(values).map(([key, value]) => ({ key, value, origin: "TENANT" })),
  credentialRefs: [],
});
const device = (id: string, status: string) => ({
  deviceId: id,
  userId: "u",
  tenantId: "t",
  status,
  lastSeen: "2026-10-19T01:00:00Z",
  hostname: `PC-${id}`,
  osBuild: "10",
  agentBuildHash: "ab".repeat(32),
});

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
});

async function render(getSettings: unknown) {
  const AppSettings = pageRegistry["app-settings"]!;
  const api = {
    shared: {
      getSettings,
      saveSettings: vi.fn(),
      testConnection: vi.fn(),
      getEntitlements: vi.fn().mockResolvedValue({
        result: { ...example, state: "EXPIRED" },
      }),
      listDevices: vi.fn().mockResolvedValue({
        result: { items: [device("1", "ACTIVE"), device("2", "REVOKED")], nextCursor: null },
      }),
      revokeDevice: vi.fn(),
    },
  };
  const bootstrap = {
    authState: "SIGNED_IN",
    enabledMethods: ["shared.getEntitlements"],
    settingsScopeIds: { tenant: TENANT, user: USER },
  };
  await act(async () => {
    root.render(<AppSettings {...({ api, bootstrap, preferences: new PreferencesStore() } as unknown as PageProps)} />);
  });
}
const okGet = vi.fn().mockImplementation(async (req: { scopeId: string }) => ({
  ok: true,
  statusCode: 200,
  result: settings(req?.scopeId ?? TENANT, { "provider.kind": "openai_compatible", "provider.baseUrl": "https://x.example/v1" }),
  etag: 'W/"e1"',
}));

describe("App settings markup", () => {
  it("has one h1 in the heading and each section is a panel with an h2", async () => {
    await render(okGet);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector(".app-heading h1")?.textContent).toBe("Cài đặt ứng dụng");
    const panels = [...container.querySelectorAll("section.panel")];
    expect(panels.length).toBeGreaterThanOrEqual(4);
    for (const p of panels) expect(p.querySelector("h2")).not.toBeNull();
  });

  it("renders provider inputs in label.field and the buttons with shared classes", async () => {
    await render(okGet);
    for (const id of ["provider-baseUrl", "provider-defaultModel", "provider-apiKey"]) {
      expect(container.querySelector(`#${id}`)?.closest("label.field")).not.toBeNull();
    }
    expect(container.querySelector('button[type="submit"].button.primary')).not.toBeNull();
  });

  it("renders devices in table.data-table with badges and danger revoke buttons", async () => {
    await render(okGet);
    const rows = [...container.querySelectorAll("table.data-table tbody tr")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector(".badge.green")?.textContent).toBe("ACTIVE");
    expect(rows[1]!.querySelector(".badge.gray")?.textContent).toBe("REVOKED");
    expect(rows[1]!.querySelector("button")).toBeNull();
    expect(rows[0]!.querySelector("button.button.small.danger")).not.toBeNull();
  });

  it("shows the license state as a toned badge", async () => {
    await render(okGet);
    expect(container.querySelector(".license-facts .badge.red")?.textContent).toBe("Đã hết hạn");
  });

  it("shows a settings load error as .note.red[role=alert]", async () => {
    await render(vi.fn().mockResolvedValue({ ok: false, statusCode: 500, error: { code: "X", message: "x", retryable: false } }));
    expect(container.querySelector(".note.red[role='alert']")).not.toBeNull();
  });
});

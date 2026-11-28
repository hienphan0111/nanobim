// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { ProjectSettingsPage } from "./project-settings.js";
import type { PageProps } from "./registry.js";
import { projectSettingsMessages as m } from "./project-settings-messages.js";

const P = "11111111-1111-4111-8111-111111111111";
const config = {
  id: "v1", projectId: P, sequence: 1, effectiveHash: "abcdefghijklmnopqrstuvwxyz", state: "APPROVED",
  values: [
    { key: "rounding.length.decimals", value: 2, origin: "TENANT_DEFAULT" },
    { key: "rounding.area.decimals", value: 3, origin: "PROJECT_OVERRIDE" },
    { key: "rounding.volume.decimals", value: 3, origin: "TENANT_DEFAULT" },
    { key: "rounding.mode", value: "HALF_UP", origin: "TENANT_DEFAULT" },
  ],
};
const basis = {
  id: "b1", projectId: P, revision: 1, etag: "e", sequence: 1, state: "APPROVED_ACTIVE", effectiveDate: "2026-01-01", sourceRevisionIds: [],
  assumptions: null, createdBy: "22222222-2222-4222-8222-222222222222", createdAt: "2026-01-01T00:00:00Z",
};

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

async function mount(over: { selected?: boolean; listError?: boolean; configError?: boolean; basisState?: string } = {}) {
  const shared = {
    getConfigVersion: over.configError
      ? vi.fn().mockRejectedValue(new Error("x"))
      : vi.fn().mockResolvedValue({ ok: true, statusCode: 200, result: config, etag: 'W/"e1"' }),
    publishProjectConfig: vi.fn(),
    listBasisVersions: over.listError
      ? vi.fn().mockRejectedValue(new Error("x"))
      : vi.fn().mockResolvedValue({ result: { items: [{ ...basis, state: over.basisState ?? basis.state }], nextCursor: null } }),
    listReferences: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }),
  };
  const project = new CurrentProjectStore();
  if (over.selected !== false) project.select({ projectId: P, code: "P", name: "P", timezone: "UTC" });
  await act(async () => {
    root.render(
      <ProjectSettingsPage
        api={{ shared } as unknown as PageProps["api"]}
        events={fakeEvents()}
        bootstrap={{ authState: "SIGNED_IN", userId: "u" } as PageProps["bootstrap"]}
        project={project}
        preferences={new PreferencesStore()}
        offlineDecision={undefined}
      />,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe("ProjectSettingsPage markup", () => {
  it("shows the heading and an empty state without a project", async () => {
    await mount({ selected: false });
    expect(container.querySelector(".app-heading h1")?.textContent).toBe(m.title);
    expect(container.querySelector(".empty-state")).not.toBeNull();
  });

  it.each(["APPROVED", "APPROVED_ACTIVE"])("renders config and %s basis as data tables with badges and field labels", async (basisState) => {
    await mount({ basisState });
    expect(container.querySelector(".app-heading h1")?.textContent).toBe(m.title);
    expect(container.querySelectorAll("table.data-table")).toHaveLength(2);
    expect(container.querySelector(".badge.green")).not.toBeNull();
    expect(container.querySelector("label.field #config-rounding\\.mode")).not.toBeNull();
    expect(container.querySelector("label.field #config-reason")).not.toBeNull();
    expect(container.querySelector("label.field input[type=date]")).not.toBeNull();
    expect(container.querySelector("button.button.primary[type=submit]")).not.toBeNull();
  });

  it("shows a load error as a red alert note", async () => {
    await mount({ listError: true });
    expect(container.querySelector(".note.red[role=alert]")).not.toBeNull();
  });

  it("shows a configuration load error as a red alert note", async () => {
    await mount({ configError: true });
    expect(container.querySelector(".note.red[role=alert]")?.textContent).toBe(m.loadFailed);
  });
});

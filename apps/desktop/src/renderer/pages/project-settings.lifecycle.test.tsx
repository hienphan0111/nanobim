// @vitest-environment jsdom
import { PreferencesStore } from "../preferences-store.js";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { ProjectSettingsPage } from "./project-settings.js";
import type { PageProps } from "./registry.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const version = (projectId: string, sequence: number) => ({
  id: `v-${projectId}`, projectId, sequence, effectiveHash: "h".repeat(64), state: "APPROVED",
  values: [{ key: "rounding.length.decimals", value: 2, origin: "TENANT_DEFAULT" }],
});
const frame = (v: unknown) => ({ ok: true, statusCode: 200, result: v, etag: 'W/"e"' });
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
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

function setup() {
  const getConfigVersion = vi.fn();
  const api = { shared: { getConfigVersion, publishProjectConfig: vi.fn(), listBasisVersions: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) } } as unknown as PageProps["api"];
  const project = new CurrentProjectStore();
  const render = (authState: string) => act(async () => {
    root.render(<ProjectSettingsPage api={api} events={fakeEvents()} bootstrap={{ authState } as PageProps["bootstrap"]} project={project} preferences={new PreferencesStore()} />);
  });
  const select = (projectId: string) => project.select({ projectId, code: projectId, name: projectId, timezone: "UTC" });
  return { getConfigVersion, project, render, select };
}

describe("project settings lifecycle", () => {
  it("drops a late response after a project switch and loads the new project", async () => {
    const s = setup();
    const late = deferred();
    s.getConfigVersion.mockImplementation(({ path }: { path: { projectId: string } }) =>
      path.projectId === P ? late.promise : Promise.resolve(frame(version(Q, 7))));
    s.select(P);
    await s.render("SIGNED_IN");
    await act(async () => s.select(Q));
    expect(container.textContent).toContain("Phiên bản: 7");
    await act(async () => late.resolve(frame(version(P, 99))));
    expect(container.textContent).not.toContain("99");
    expect(container.textContent).toContain("Phiên bản: 7");
  });

  it("clears the rendered config on sign-out", async () => {
    const s = setup();
    s.getConfigVersion.mockResolvedValue(frame(version(P, 3)));
    s.select(P);
    await s.render("SIGNED_IN");
    expect(container.textContent).toContain("Phiên bản: 3");
    await s.render("SIGNED_OUT");
    expect(container.textContent).not.toContain("Phiên bản");
  });
});

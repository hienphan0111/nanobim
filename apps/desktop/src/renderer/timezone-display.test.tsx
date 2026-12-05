// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBridgeApi } from "@mach-bim/desktop-preload";
import { CurrentProjectStore } from "./current-project.js";
import { InboxPanel } from "./notifications/InboxPanel.js";
import { PageOutlet, type PageProps } from "./pages/registry.js";
import { PreferencesStore } from "./preferences-store.js";
import { fakeEvents } from "./project-events.test-helpers.js";

const id = "00000000-0000-4000-8000-000000000001";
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

it("updates the open inbox from the preference store without reloading notifications", async () => {
  const preferences = new PreferencesStore();
  const project = new CurrentProjectStore();
  const bridge = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: id });
  const createdAt = "2026-10-25T00:00:00Z";
  const getNotifications = vi.fn().mockResolvedValue({ result: {
    items: [{ id, eventId: id, recipientId: id, projectId: id, type: "issue.assigned", createdAt, readAt: null }],
    nextCursor: null,
  } });
  const api = { shared: { ...bridge.shared, getNotifications } };
  await act(async () => root.render(<StrictMode><InboxPanel api={api} events={{ subscribe: vi.fn() }} project={project} preferences={preferences} /></StrictMode>));
  const toggle = container.querySelector("button");
  if (!toggle) throw new Error("Missing inbox toggle");
  await act(async () => toggle.click());
  expect(container.querySelector("time")?.textContent).toBe("2026-10-25 07:00:00");
  await act(async () => preferences.set({ ...preferences.getState(), timezoneDisplay: "Asia/Tokyo" }));
  expect(container.querySelector("time")?.textContent).toBe("2026-10-25 09:00:00");
  expect(container.querySelector("time")?.getAttribute("datetime")).toBe(createdAt);
  await act(async () => preferences.reset());
  expect(container.querySelector("time")?.textContent).toBe("2026-10-25 07:00:00");
  expect(getNotifications).toHaveBeenCalledTimes(1);
});

it.each([
  ["history", "2026-10-25 23:00:00", "2026-10-26 01:00:00"],
  ["issues", "25/10/2026", "26/10/2026"],
])("keeps %s in the project timezone when the display preference differs and changes", async (route, expected, tokyo) => {
  const listSelector = route === "history" ? ".thread" : "tbody";
  const preferences = new PreferencesStore();
  preferences.set({ ...preferences.getState(), timezoneDisplay: "Asia/Tokyo" });
  const project = new CurrentProjectStore();
  project.select({ projectId: id, code: "P", name: "Project", timezone: "Asia/Ho_Chi_Minh" });
  // At 16:00Z Tokyo is on the next day, while Ho Chi Minh City is still on October 25.
  const timestamp = "2026-10-25T16:00:00Z";
  const bridge = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: id });
  const props: PageProps = {
    api: { ...bridge, shared: { ...bridge.shared,
      readAudit: vi.fn().mockResolvedValue({ result: { items: [{
        id, projectId: id, actorId: id, action: "issue.create", entityId: id,
        entityRevision: 1, outcome: "SUCCESS", correlationId: id, occurredAt: timestamp,
      }], nextCursor: null } }),
      listIssues: vi.fn().mockResolvedValue({ result: { items: [{
        id, projectId: id, revision: 1, status: "OPEN", title: "Issue", assigneeId: id,
        source: { kind: "GENERAL" }, createdAt: timestamp,
      }], nextCursor: null } }),
    } },
    bootstrap: {
      bridgeVersion: 1, specVersion: "2.2", rendererSessionId: id,
      authState: "SIGNED_IN", userId: id, agentState: "OFFLINE", agentBuildHash: null, enabledMethods: [],
    },
    events: fakeEvents(), project, preferences,
  };
  await act(async () => root.render(<PageOutlet route={route} {...props} />));
  expect(container.querySelector(listSelector)?.textContent).toContain(expected);
  expect(container.querySelector(listSelector)?.textContent).not.toContain(tokyo);
  await act(async () => {
    preferences.set({ ...preferences.getState(), timezoneDisplay: "UTC" });
    root.render(<PageOutlet route={route} {...props} />);
  });
  expect(container.querySelector(listSelector)?.textContent).toContain(expected);
});

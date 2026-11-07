// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { desktopMessages } from "../messages.js";
import { IssueListPage } from "./issue-list.js";
import { pendingIssueOpen } from "./pending-issue-open.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import type { IssueItem } from "./issue-list-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const U = "33333333-3333-4333-8333-333333333333";
const issue = (title: string, projectId = P): IssueItem => ({
  id: projectId,
  projectId,
  revision: 1,
  status: "OPEN",
  title,
  assigneeId: U,
  source: { kind: "GENERAL" },
  createdAt: "2026-10-18T23:30:00Z",
});
const ok = (items: IssueItem[]) => ({ result: { items, nextCursor: null } });
const select = (store: CurrentProjectStore, projectId: string) =>
  store.select({ projectId, code: projectId, name: projectId, timezone: "Asia/Ho_Chi_Minh" });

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
  const listIssues = vi.fn();
  const getIssue = vi.fn();
  const api = { shared: { listIssues, getIssue, createIssue: vi.fn(), transitionIssue: vi.fn(), addIssueComment: vi.fn() }, assets: { getViewpointImage: vi.fn() } };
  const project = new CurrentProjectStore();
  const events = fakeEvents();
  const mount = () => act(async () => {
    root.render(<StrictMode><IssueListPage api={api} events={events} bootstrap={{ userId: U }} project={project} /></StrictMode>);
  });
  return { listIssues, getIssue, project, mount, events };
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

describe("issue list lifecycle", () => {
  it("loads and applies filters after Strict Mode replays effects", async () => {
    const { listIssues, project, mount } = setup();
    select(project, P);
    listIssues.mockResolvedValue(ok([issue("Visible issue")]));
    await mount();
    expect(container.textContent).toContain("Visible issue");
    expect(container.textContent).toContain("19/10/2026");
    await act(async () => button("Việc của tôi").click());
    expect(listIssues.mock.lastCall?.[0]).toEqual({ path: { projectId: P }, query: { assigneeId: U, limit: 50 } });
    expect(container.textContent).toContain("Visible issue");
  });

  it("resets view and filters on project switch and drops late responses", async () => {
    const { listIssues, project, mount } = setup();
    select(project, P);
    listIssues.mockResolvedValue(ok([]));
    await mount();
    await act(async () => button("Việc của tôi").click());
    const overdue = container.querySelector('input[type="checkbox"]');
    if (!(overdue instanceof HTMLInputElement)) throw new Error("Missing overdue checkbox");
    let resolve!: (value: ReturnType<typeof ok>) => void;
    listIssues.mockReturnValueOnce(new Promise<ReturnType<typeof ok>>((r) => { resolve = r; }));
    await act(async () => overdue.click());
    expect(listIssues.mock.lastCall?.[0].query).toEqual({ assigneeId: U, overdue: true, limit: 50 });
    listIssues.mockResolvedValue(ok([issue("Q issue", Q)]));
    await act(async () => select(project, Q));
    expect(listIssues.mock.lastCall?.[0]).toEqual({ path: { projectId: Q }, query: { limit: 50 } });
    await act(async () => resolve(ok([issue("Late P issue")])));
    expect(container.textContent).toContain("Q issue");
    expect(container.textContent).not.toContain("Late P issue");
    expect(button("Tất cả").getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('input:checked')).toBeNull();
  });

  it("shows Tải lại after a 422 and reload() reissues the request", async () => {
    const { listIssues, project, mount } = setup();
    select(project, P);
    listIssues.mockResolvedValue({ statusCode: 422, error: { code: "UNPROCESSABLE_ENTITY" } });
    await mount();
    const calls = listIssues.mock.calls.length;
    listIssues.mockResolvedValue(ok([issue("Recovered issue")]));
    await act(async () => button("Tải lại").click());
    expect(listIssues.mock.calls.length).toBe(calls + 1);
    expect(container.textContent).toContain("Recovered issue");
    expect(container.textContent).not.toContain("Tải lại");
  });

  it("makes no request when mounted without a project", async () => {
    const { listIssues, mount } = setup();
    await mount();
    expect(listIssues).not.toHaveBeenCalled();
    expect(container.querySelector("a")?.getAttribute("href")).toBe("#/project-management");
  });

  it("opens the detail panel on title click and closes it on project switch", async () => {
    const { listIssues, getIssue, project, mount } = setup();
    select(project, P);
    listIssues.mockResolvedValue(ok([issue("Nứt tường")]));
    getIssue.mockResolvedValue({ result: { ...issue("Nứt tường") }, etag: 'W/"abc"' });
    await mount();
    await act(async () => button("Nứt tường").click());
    // Strict Mode replays the effect once; each call carries the same ids.
    expect(getIssue.mock.calls.length).toBeLessThanOrEqual(2);
    expect(getIssue).toHaveBeenCalledWith({ path: { projectId: P, issueId: P } });
    expect(container.querySelector("aside")?.textContent).toContain("Mở");
    expect(container.querySelector("aside")?.textContent).not.toContain("ETag");
    listIssues.mockResolvedValue(ok([]));
    await act(async () => select(project, Q));
    expect(container.querySelector("aside")).toBeNull();
  });

  it("shows the server error code and a Tải lại button in the panel, and retries only on click", async () => {
    const { listIssues, getIssue, project, mount } = setup();
    select(project, P);
    listIssues.mockResolvedValue(ok([issue("Nứt tường")]));
    getIssue.mockResolvedValue({ error: { code: "NOT_FOUND" } });
    await mount();
    await act(async () => button("Nứt tường").click());
    const panel = () => container.querySelector("aside");
    expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain("NOT_FOUND");
    const calls = getIssue.mock.calls.length;
    await act(async () => {});
    expect(getIssue.mock.calls.length).toBe(calls);
    getIssue.mockResolvedValue({ result: issue("Nứt tường"), etag: '"1"' });
    await act(async () => button("Tải lại").click());
    expect(getIssue.mock.calls.length).toBe(calls + 1);
    expect(panel()?.querySelector('[role="alert"]')).toBeNull();
    expect(panel()?.textContent).toContain("○ Mở");
  });

  it("says editing is unavailable when the read carries no etag", async () => {
    const { listIssues, getIssue, project, mount } = setup();
    select(project, P);
    listIssues.mockResolvedValue(ok([issue("Nứt tường")]));
    getIssue.mockResolvedValue({ result: issue("Nứt tường") });
    await mount();
    await act(async () => button("Nứt tường").click());
    expect(container.querySelector("aside")?.textContent).toContain("ETag");
  });

  it("shows the banner only when pending; clicking reloads once and hides it", async () => {
    const { listIssues, project, mount, events } = setup();
    select(project, P);
    listIssues.mockResolvedValue(ok([]));
    await mount();
    expect(container.textContent).not.toContain(desktopMessages.issueList.eventsChanged);
    await act(async () => events.emit({ eventId: "e1", type: "issue.created", projectId: P }));
    expect(container.textContent).toContain(desktopMessages.issueList.eventsChanged);
    const calls = listIssues.mock.calls.length;
    const banner = container.querySelector('[role="status"] button');
    if (!(banner instanceof HTMLButtonElement)) throw new Error("Missing banner button");
    await act(async () => banner.click());
    expect(listIssues.mock.calls.length).toBe(calls + 1);
    expect(container.textContent).not.toContain(desktopMessages.issueList.eventsChanged);
  });

  it("keeps working without a banner when subscribe rejects", async () => {
    const { listIssues, project, mount, events } = setup();
    select(project, P);
    events.subscribe.mockRejectedValue(new Error("nope"));
    listIssues.mockResolvedValue(ok([issue("Still here")]));
    await mount();
    expect(container.textContent).toContain("Still here");
    expect(container.textContent).not.toContain(desktopMessages.issueList.eventsChanged);
  });

  it("disposes the old subscription and subscribes for the new project on switch", async () => {
    const { listIssues, project, mount, events } = setup();
    select(project, P);
    listIssues.mockResolvedValue(ok([]));
    await mount();
    // Strict Mode's discarded first effect already unsubscribed; track the live subscription.
    const live = events.unsubscribes.at(-1)!;
    expect(live).not.toHaveBeenCalled();
    const before = events.subscribe.mock.calls.length;
    await act(async () => select(project, Q));
    expect(live).toHaveBeenCalledTimes(1);
    expect(events.subscribe.mock.calls.length).toBeGreaterThan(before);
    expect(events.subscribe.mock.lastCall?.[0]).toEqual({ path: { projectId: Q } });
  });

  it("opens the pending issue once on mount (even under Strict Mode) and not on a later visit", async () => {
    const { listIssues, getIssue, project, mount } = setup();
    select(project, P);
    listIssues.mockResolvedValue(ok([]));
    getIssue.mockResolvedValue({ error: { code: "NOT_FOUND" }, statusCode: 404 });
    pendingIssueOpen.request("iss-9");
    await mount();
    expect(getIssue).toHaveBeenCalled();
    expect(getIssue.mock.calls[0]![0]).toEqual({ path: { projectId: P, issueId: "iss-9" } });
    expect(pendingIssueOpen.take()).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(container);
    getIssue.mockClear();
    await mount();
    expect(getIssue).not.toHaveBeenCalled();
  });
});

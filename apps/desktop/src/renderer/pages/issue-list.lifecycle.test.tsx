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
import { EXPECTED_ADAPTER_HASH_KEY } from "../expected-adapter-hash.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const U = "33333333-3333-4333-8333-333333333333";
const issue = (title: string, projectId = P): IssueItem => ({
  id: projectId,
  projectId,
  revision: 1,
  code: "ISS-1",
  allowedActions: [],
  attachmentRevisionIds: [],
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
  const api = { shared: { listIssues, getIssue, createIssue: vi.fn(), transitionIssue: vi.fn(), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) }, assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() } };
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
    expect(button("Tất cả").getAttribute("aria-pressed")).toBe("true");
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
    expect(container.querySelector(".issue-layout > section.panel")?.textContent).toContain("Mở");
    expect(container.querySelector(".issue-layout > section.panel")?.textContent).not.toContain("ETag");
    listIssues.mockResolvedValue(ok([]));
    await act(async () => select(project, Q));
    expect(container.querySelector(".issue-layout > section.panel")).toBeNull();
  });

  it("shows the server error code and a Tải lại button in the panel, and retries only on click", async () => {
    const { listIssues, getIssue, project, mount } = setup();
    select(project, P);
    listIssues.mockResolvedValue(ok([issue("Nứt tường")]));
    getIssue.mockResolvedValue({ error: { code: "NOT_FOUND" } });
    await mount();
    await act(async () => button("Nứt tường").click());
    const panel = () => container.querySelector(".issue-layout > section.panel");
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
    expect(container.querySelector(".issue-layout > section.panel")?.textContent).toContain("ETag");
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

describe("issue list Revit mount", () => {
  const H = "a".repeat(64);
  const B = "00000000-0000-4000-8000-000000000001";
  const rctx = { bindingId: B, sessionId: "00000000-0000-4000-8000-000000000002", documentKey: "d1", epoch: 1, revitBuild: "25.0" };
  const connection = (contexts: unknown[]) => ({
    result: {
      contractVersion: "2.1", deviceId: "d", state: "READY", contexts, capabilities: [],
      checkedAt: "2026-11-02T10:00:00Z", workerBuildHash: "b".repeat(64), expectedAdapterBuildHash: H,
      adapterBuildHash: H, adapterContractVersion: "2.1", processId: 42,
    },
  });
  const applied = {
    result: { operationId: "00000000-0000-4000-8000-000000000010", state: "APPLIED", actualContext: rctx, actualViewUniqueId: "v1", selectedUniqueIds: ["a"], warnings: [] },
  };

  async function open(methods: string[], withLocal = true) {
    window.localStorage.setItem(EXPECTED_ADAPTER_HASH_KEY, H);
    const listIssues = vi.fn().mockResolvedValue(ok([{ ...issue("Nứt tường"), source: { kind: "MODEL", bindingId: B } }]));
    const getIssue = vi.fn().mockResolvedValue({
      result: { ...issue("Nứt tường"), source: { kind: "MODEL", bindingId: B }, viewpointId: "00000000-0000-4000-8000-0000000000d1" },
      etag: '"1"',
    });
    const localHandshake = vi.fn().mockResolvedValue(connection([rctx]));
    const localContext = vi.fn().mockResolvedValue(connection([rctx]));
    const focusServerViewpoint = vi.fn().mockResolvedValue(applied);
    const api = {
      shared: { listIssues, getIssue, createIssue: vi.fn(), transitionIssue: vi.fn(), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) },
      assets: { getViewpointImage: vi.fn().mockResolvedValue({ result: { imageUrl: "app://x" } }) },
      ...(withLocal ? { local: { localHandshake, localContext } } : {}),
      desktop: { focusServerViewpoint },
    };
    const project = new CurrentProjectStore();
    select(project, P);
    const events = fakeEvents();
    const render = (enabledMethods: string[]) => act(async () => {
      root.render(<IssueListPage api={api as never} events={events} bootstrap={{ userId: U, enabledMethods: enabledMethods as never, agentState: "READY", agentBuildHash: "b".repeat(64) }} project={project} />);
    });
    await render(methods);
    await act(async () => button("Nứt tường").click());
    return { localHandshake, focusServerViewpoint, render, project };
  }
  const focusButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Mở vị trí issue trong Revit"]');
  const ALL = ["local.localHandshake", "local.localContext", "desktop.focusServerViewpoint"];
  afterEach(() => window.localStorage.clear());

  it("mounts the connection section and focuses with the polled context", async () => {
    const s = await open(ALL);
    expect(s.localHandshake).toHaveBeenCalled();
    await act(async () => focusButton()!.click());
    expect(s.focusServerViewpoint).toHaveBeenCalledWith({
      projectId: P, viewpointId: "00000000-0000-4000-8000-0000000000d1", expectedContext: rctx,
    });
    expect(container.textContent).toContain("Đã mở view trong Revit, chọn 1 phần tử.");
  });

  it("does not mount the section and hides the button when the local methods are disabled", async () => {
    const s = await open(["desktop.focusServerViewpoint"]);
    expect(s.localHandshake).not.toHaveBeenCalled();
    expect(focusButton()).toBeNull();
  });

  it("hides the button when focusServerViewpoint is not advertised", async () => {
    await open(["local.localHandshake", "local.localContext"]);
    expect(focusButton()).toBeNull();
  });

  it("discards old contexts while a re-enabled connection is still checking", async () => {
    const s = await open(ALL);
    await s.render(["desktop.focusServerViewpoint"]);
    s.localHandshake.mockReturnValueOnce(new Promise(() => {}));
    await s.render(ALL);
    await act(async () => focusButton()!.click());
    expect(s.focusServerViewpoint).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Mở model của issue này trong Revit rồi thử lại.");
  });

  it("discards old contexts after clearing and reselecting the project", async () => {
    const s = await open(ALL);
    await act(async () => s.project.clear());
    s.localHandshake.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => select(s.project, P));
    await act(async () => button("Nứt tường").click());
    await act(async () => focusButton()!.click());
    expect(s.focusServerViewpoint).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Mở model của issue này trong Revit rồi thử lại.");
  });

  describe("counts, tabs and export", () => {
    const counts = { open: 7, assignedToMe: 5, awaitingMyReview: 2, overdue: 1, asOf: "2026-11-29T00:00:00Z" };
    function setupAll(userId: string | null = U) {
      const listIssues = vi.fn().mockResolvedValue(ok([]));
      const getIssueCounts = vi.fn();
      const exportIssues = vi.fn();
      const api = {
        shared: { listIssues, getIssueCounts, getIssue: vi.fn(), createIssue: vi.fn(), transitionIssue: vi.fn(), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) },
        assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn(), exportIssues },
      };
      const project = new CurrentProjectStore();
      select(project, P);
      const mount = () => act(async () => {
        root.render(<IssueListPage api={api} events={fakeEvents()} bootstrap={{ userId }} project={project} />);
      });
      return { listIssues, getIssueCounts, exportIssues, mount };
    }

    it("reloads the rows and the counts after a transition made in the detail panel", async () => {
      const open = { ...issue("Nứt tường"), status: "TRIAGED" as const, allowedActions: ["START" as const] };
      const started = { ...open, status: "IN_PROGRESS" as const, allowedActions: [], revision: 2 };
      const listIssues = vi.fn().mockResolvedValueOnce(ok([open])).mockResolvedValue(ok([started]));
      const getIssueCounts = vi.fn().mockResolvedValue({ result: counts });
      const api = {
        shared: {
          listIssues, getIssueCounts, getIssue: vi.fn().mockResolvedValue({ result: open, etag: '"1"' }), createIssue: vi.fn(),
          transitionIssue: vi.fn().mockResolvedValue({ result: started, etag: '"2"' }), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn(),
          addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }),
        },
        assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() },
      };
      const project = new CurrentProjectStore();
      select(project, P);
      await act(async () => {
        root.render(<IssueListPage api={api} events={fakeEvents()} bootstrap={{ userId: U }} project={project} />);
      });
      await act(async () => button("Nứt tường").click());
      await act(async () => button("Bắt đầu").click());
      expect(api.shared.transitionIssue).toHaveBeenCalledTimes(1);
      expect(listIssues).toHaveBeenCalledTimes(2);
      expect(getIssueCounts).toHaveBeenCalledTimes(2);
      expect(container.querySelector("table.issue-table tbody")!.textContent).toContain("Đang xử lý");
    });

    it("renders the four numbers after one counts call", async () => {
      const { getIssueCounts, mount } = setupAll();
      getIssueCounts.mockResolvedValue({ result: counts });
      await mount();
      expect(getIssueCounts).toHaveBeenCalledTimes(1);
      const values = [...container.querySelectorAll(".metric-value")].map((n) => n.textContent);
      expect(values).toEqual(["7", "5", "2", "1"]);
    });

    it("shows dashes and exactly one red notice when counts fail", async () => {
      const { getIssueCounts, mount } = setupAll();
      getIssueCounts.mockResolvedValue({ statusCode: 500, error: { code: "INTERNAL" } });
      await mount();
      const values = [...container.querySelectorAll(".metric-value")].map((n) => n.textContent);
      expect(values).toEqual(["—", "—", "—", "—"]);
      expect(container.querySelectorAll(".note.red")).toHaveLength(1);
    });

    it("sends createdBy and awaitingMyReview from the tabs; both are disabled without a userId", async () => {
      const { listIssues, getIssueCounts, mount } = setupAll();
      getIssueCounts.mockResolvedValue({ result: counts });
      await mount();
      await act(async () => button("Tôi tạo").click());
      expect(listIssues.mock.lastCall?.[0].query).toEqual({ createdBy: U, limit: 50 });
      await act(async () => button("Chờ tôi review").click());
      expect(listIssues.mock.lastCall?.[0].query).toEqual({ awaitingMyReview: true, limit: 50 });
    });

    it("disables the user-bound tabs with a tooltip when there is no userId", async () => {
      const { getIssueCounts, mount } = setupAll(null);
      getIssueCounts.mockResolvedValue({ result: counts });
      await mount();
      for (const label of ["Việc của tôi", "Tôi tạo", "Chờ tôi review"]) {
        expect(button(label).disabled).toBe(true);
        expect(button(label).title).toBe("Chưa hỗ trợ");
      }
    });

    it("export: saved shows a green notice, cancel shows none, too-large shows the exact message", async () => {
      const { getIssueCounts, exportIssues, mount } = setupAll();
      getIssueCounts.mockResolvedValue({ result: counts });
      await mount();
      let resolve!: (v: unknown) => void;
      exportIssues.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
      await act(async () => button("Xuất CSV").click());
      expect(button("Xuất CSV").disabled).toBe(true);
      await act(async () => resolve({ result: { cancelled: false, saved: true } }));
      expect(container.querySelector(".note.green")?.textContent).toContain("Đã lưu file CSV.");
      expect(exportIssues).toHaveBeenCalledWith({ projectId: P, query: {} });
      exportIssues.mockResolvedValueOnce({ result: { cancelled: true, saved: false } });
      await act(async () => button("Xuất CSV").click());
      expect(container.querySelector(".note.green")).toBeNull();
      expect(container.querySelector(".note.red")).toBeNull();
      exportIssues.mockResolvedValueOnce({ statusCode: 422, error: { code: "EXPORT_TOO_LARGE" } });
      await act(async () => button("Xuất CSV").click());
      expect(container.querySelector(".note.red")?.textContent).toContain(
        "Danh sách quá lớn để xuất (tối đa 5 000 dòng). Hãy lọc bớt.",
      );
    });
  });
});

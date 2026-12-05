// @vitest-environment jsdom
import { act, StrictMode, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOARD_STATUS_ORDER } from "@mach-bim/issue-core";
import { CurrentProjectStore } from "../current-project.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { MemberDirectory } from "./member-directory.js";
import { IssueBoard, type VisibilityEntry } from "./issue-board.js";
import { IssueListPage } from "./issue-list.js";
import type { IssueItem } from "./issue-list-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const U = "33333333-3333-4333-8333-333333333333";
const issue = (id: string, status: string, extra: Partial<IssueItem> = {}): IssueItem => ({
  id,
  projectId: P,
  revision: 1,
  code: `ISS-${id}`,
  allowedActions: [],
  attachmentRevisionIds: [],
  status: status as IssueItem["status"],
  title: `Title ${id}`,
  assigneeId: U,
  source: { kind: "GENERAL" },
  createdAt: "2026-10-18T23:30:00Z",
  ...extra,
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

const render = (el: ReactElement) => act(async () => root.render(el));
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const byText = (label: string) => {
  const found = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
};

function fakeObserver() {
  let cb: (e: readonly VisibilityEntry[]) => void = () => undefined;
  const observed = new Set<Element>();
  const calls = { observe: 0 };
  return {
    calls,
    factory: (callback: typeof cb) => {
      cb = callback;
      return {
        observe: (t: Element) => {
          calls.observe += 1;
          observed.add(t);
        },
        unobserve: (t: Element) => observed.delete(t),
        disconnect: () => observed.clear(),
      };
    },
    show: (el: Element) => act(async () => cb([{ target: el, isIntersecting: true }])),
    hide: (el: Element) => act(async () => cb([{ target: el, isIntersecting: false }])),
  };
}

function board(listIssues: ReturnType<typeof vi.fn>, assets: object, obs = fakeObserver(), filters = {}) {
  const directory = new MemberDirectory({ shared: {} } as never, U);
  return {
    obs,
    el: (
      <IssueBoard
        api={{ shared: { listIssues }, assets } as never}
        projectId={P}
        userId={U}
        view="ALL"
        filters={filters}
        timezone="UTC"
        directory={directory}
        onOpen={vi.fn()}
        createObserver={obs.factory}
      />
    ),
  };
}

describe("issue board", () => {
  it("renders six ordered columns, each with its own status payload and the filters", async () => {
    const listIssues = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
    await render(board(listIssues, {}, undefined, { severity: "HIGH" }).el);
    const statuses = [...container.querySelectorAll("[data-status]")].map((e) => e.getAttribute("data-status"));
    expect(statuses).toEqual([...BOARD_STATUS_ORDER]);
    expect(listIssues.mock.calls.map((c) => c[0].query)).toEqual(
      BOARD_STATUS_ORDER.map((status) => ({ status, severity: "HIGH", limit: 20 })),
    );
  });

  it("loads its cards under StrictMode, where effects are set up, cleaned up and set up again", async () => {
    const listIssues = vi.fn(async (p: { query: { status: string } }) => ({
      result: { items: p.query.status === "OPEN" ? [issue("a", "OPEN")] : [], nextCursor: null },
    }));
    await render(<StrictMode>{board(listIssues, {}).el}</StrictMode>);
    await act(async () => undefined);
    expect(container.querySelectorAll(".issue-board-card")).toHaveLength(1);
  });

  it("'Tải thêm' requests only that column's next cursor", async () => {
    const listIssues = vi.fn(async (p: { query: { status: string; cursor?: string } }) => ({
      result: { items: [issue(p.query.status + (p.query.cursor ?? ""), p.query.status)], nextCursor: p.query.status === "TRIAGED" && !p.query.cursor ? "c1" : null },
    }));
    await render(board(listIssues, {}).el);
    expect(listIssues).toHaveBeenCalledTimes(6);
    await click(byText("Tải thêm"));
    expect(listIssues).toHaveBeenCalledTimes(7);
    expect(listIssues.mock.lastCall?.[0].query).toEqual({ status: "TRIAGED", limit: 20, cursor: "c1" });
  });

  it("requests thumbnails only for cards reported visible and releases them after leaving", async () => {
    vi.useFakeTimers();
    try {
      const getViewpointImage = vi.fn().mockResolvedValue({ result: { imageUrl: "blob:vp" } });
      const getIssueEvidenceImage = vi.fn().mockResolvedValue({ result: { imageUrl: "blob:ev" } });
      const items: Record<string, IssueItem[]> = {
        OPEN: [issue("a", "OPEN", { viewpointId: "v1" }), issue("b", "OPEN", { attachmentRevisionIds: ["r1"] })],
        TRIAGED: [issue("c", "TRIAGED")],
      };
      const listIssues = vi.fn(async (p: { query: { status: string } }) => ({ result: { items: items[p.query.status] ?? [], nextCursor: null } }));
      const { obs, el } = board(listIssues, { getViewpointImage, getIssueEvidenceImage });
      await render(el);
      expect(getViewpointImage).not.toHaveBeenCalled();
      expect(getIssueEvidenceImage).not.toHaveBeenCalled();
      const cards = [...container.querySelectorAll(".issue-board-card")];
      await obs.show(cards[0]!);
      expect(getViewpointImage).toHaveBeenCalledWith({ projectId: P, viewpointId: "v1" });
      expect(getIssueEvidenceImage).not.toHaveBeenCalled();
      expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:vp");
      await obs.show(cards[1]!);
      expect(getIssueEvidenceImage).toHaveBeenCalledWith({ projectId: P, issueId: "b", sourceRevisionId: "r1" });
      await obs.show(cards[2]!); // no image: nothing requested
      expect(getViewpointImage).toHaveBeenCalledTimes(1);
      await obs.hide(cards[0]!);
      await act(async () => void vi.advanceTimersByTime(31_000));
      expect(container.querySelectorAll("img")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing for columns the status filter excludes and shows them empty", async () => {
    const listIssues = vi.fn(async (p: { query: { status: string } }) => ({ result: { items: [issue("x", p.query.status)], nextCursor: null } }));
    await render(board(listIssues, {}, undefined, { status: "CLOSED" }).el);
    expect(listIssues.mock.calls.map((c) => c[0].query.status)).toEqual(["CLOSED"]);
    const cardsIn = (status: string) => container.querySelectorAll(`[data-status="${status}"] .issue-board-card`).length;
    expect(cardsIn("CLOSED")).toBe(1);
    expect(cardsIn("OPEN")).toBe(0);
    expect(container.querySelector('[data-status="OPEN"]')?.textContent).toContain("Không có issue.");
  });

  it("drops a column's stale reply when the filters change", async () => {
    let releaseStale: () => void = () => undefined;
    const listIssues = vi.fn((p: { query: { status: string; severity?: string } }) => {
      const reply = { result: { items: [issue(`${p.query.status}-${p.query.severity ?? "any"}`, p.query.status)], nextCursor: null } };
      if (p.query.status === "OPEN" && p.query.severity === undefined) {
        return new Promise((resolve) => (releaseStale = () => resolve(reply)));
      }
      return Promise.resolve(reply);
    });
    await render(board(listIssues, {}).el);
    await render(board(listIssues, {}, undefined, { severity: "HIGH" }).el);
    await act(async () => releaseStale());
    const codes = [...container.querySelectorAll('[data-status="OPEN"] .issue-board-code')].map((e) => e.textContent);
    expect(codes).toEqual(["ISS-OPEN-HIGH"]);
  });

  it("does not re-observe cards when the board re-renders", async () => {
    const getViewpointImage = vi.fn().mockResolvedValue({ result: { imageUrl: "blob:vp" } });
    const listIssues = vi.fn(async (p: { query: { status: string } }) => ({
      result: { items: p.query.status === "OPEN" ? [issue("a", "OPEN", { viewpointId: "v1" }), issue("b", "OPEN")] : [], nextCursor: null },
    }));
    const { obs, el } = board(listIssues, { getViewpointImage });
    await render(el);
    expect(obs.calls.observe).toBe(2);
    await obs.show(container.querySelector(".issue-board-card")!);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:vp");
    expect(obs.calls.observe).toBe(2);
  });

  it("opens the detail panel and keeps filters across Bảng → Danh sách → Bảng", async () => {
    const listIssues = vi.fn(async (p: { query: { status?: string } }) => ({
      result: { items: p.query.status === "OPEN" ? [issue("a", "OPEN")] : [], nextCursor: null },
    }));
    const getIssue = vi.fn().mockResolvedValue({ error: { code: "NOT_FOUND" } });
    const api = { shared: { listIssues, getIssue, createIssue: vi.fn(), transitionIssue: vi.fn(), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn(), addIssueComment: vi.fn() }, assets: { getViewpointImage: vi.fn() } };
    const project = new CurrentProjectStore();
    project.select({ projectId: P, code: P, name: P, timezone: "UTC" });
    await render(<IssueListPage api={api as never} events={fakeEvents()} bootstrap={{ userId: U }} project={project} />);
    await click(byText("Bảng"));
    const select = container.querySelector<HTMLSelectElement>("#issue-list-severity")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "HIGH");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(listIssues.mock.lastCall?.[0].query).toMatchObject({ severity: "HIGH", limit: 20 });
    await click(byText("Danh sách"));
    await click(byText("Bảng"));
    expect(container.querySelector<HTMLSelectElement>("#issue-list-severity")!.value).toBe("HIGH");
    expect(listIssues.mock.lastCall?.[0].query).toMatchObject({ severity: "HIGH", limit: 20 });
    await click(container.querySelector(".issue-board-card")!);
    expect(getIssue).toHaveBeenCalledWith(expect.objectContaining({ path: expect.objectContaining({ issueId: "a" }) }));
  });
});

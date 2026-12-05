// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { IssueListPage, type IssueListPageApi } from "./issue-list.js";
import type { IssueItem } from "./issue-list-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const U = "33333333-3333-4333-8333-333333333333";
const item = (status: string, n: number): IssueItem => ({
  id: `${n}`.padStart(8, "0") + "-1111-4111-8111-111111111111",
  projectId: P,
  revision: 1,
  code: "ISS-1",
  allowedActions: [],
  attachmentRevisionIds: [],
  status: status as IssueItem["status"],
  title: `Issue ${status}`,
  assigneeId: U,
  source: { kind: "GENERAL" },
  createdAt: "2026-10-18T23:30:00Z",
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

async function mount(listIssues: IssueListPageApi["shared"]["listIssues"], withProject: boolean) {
  const api = { shared: { listIssues, getIssue: vi.fn(), createIssue: vi.fn(), transitionIssue: vi.fn(), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) }, assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() } };
  const project = new CurrentProjectStore();
  if (withProject) project.select({ projectId: P, code: "P", name: "P", timezone: "UTC" });
  await act(async () => {
    root.render(<IssueListPage api={api} events={fakeEvents()} bootstrap={{ userId: U }} project={project} />);
  });
}

describe("issue list markup", () => {
  it("renders the only h1, eyebrow, a primary create button and pressed tabs", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) as never, true);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector(".app-heading h1")?.textContent).toBe("Quản lý Issues");
    expect(container.querySelector(".app-heading .eyebrow")?.textContent).toBe("REVIEW & PHỐI HỢP");
    expect(container.querySelector(".app-heading .button.primary")?.textContent).toContain("Tạo issue");
    expect(container.querySelector(".tabs-compact button.active")?.getAttribute("aria-pressed")).toBe("true");
    for (const el of container.querySelectorAll("button, select, table")) {
      expect(el.className, el.outerHTML).not.toBe("");
    }
  });

  it("renders the table with a badge tone per status and gray for unknown codes", async () => {
    const statuses = ["CLOSED", "IN_PROGRESS", "TRIAGED", "OPEN", "REOPENED", "RESOLVED_PENDING_CHECK", "WEIRD"];
    await mount(vi.fn().mockResolvedValue({ result: { items: statuses.map(item), nextCursor: null } }) as never, true);
    expect(container.querySelector(".table-scroll > table.data-table.issue-table")).not.toBeNull();
    const tones: Record<string, string> = {
      CLOSED: "green", IN_PROGRESS: "blue", TRIAGED: "blue", OPEN: "amber", REOPENED: "amber", RESOLVED_PENDING_CHECK: "amber", WEIRD: "gray",
    };
    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(statuses.length);
    statuses.forEach((s, n) => {
      expect(rows[n]!.querySelector(`.badge.${tones[s]}`)).not.toBeNull();
    });
    expect(rows[6]!.querySelector(".badge.gray")?.textContent).toContain("WEIRD");
  });

  it("shows an empty state with the project link and no call when no project is selected", async () => {
    const listIssues = vi.fn();
    await mount(listIssues as never, false);
    expect(container.querySelector(".empty-state a")?.getAttribute("href")).toBe("#/project-management");
    expect(listIssues).not.toHaveBeenCalled();
  });

  it("shows an empty state for an empty list and a red alert on load failure", async () => {
    await mount(vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) as never, true);
    expect(container.querySelector(".empty-state")).not.toBeNull();
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount(vi.fn().mockResolvedValue({ statusCode: 500, error: { code: "INTERNAL" } }) as never, true);
    expect(container.querySelector(".note.red[role=alert]")).not.toBeNull();
  });

  it("labels every filter control and clears all filters in one click", async () => {
    const listIssues = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
    await mount(listIssues as never, true);
    for (const id of ["issue-list-search", "issue-list-status", "issue-list-severity", "issue-list-assignee", "issue-list-source"]) {
      expect(container.querySelector(`label[for=${id}]`)?.textContent, id).not.toBe("");
      expect(container.querySelector(`#${id}`), id).not.toBeNull();
    }
    const clear = [...container.querySelectorAll("button")].find((b) => b.textContent === "Xóa bộ lọc") as HTMLButtonElement;
    expect(clear.disabled).toBe(true);
    const source = container.querySelector("#issue-list-source") as HTMLSelectElement;
    await act(async () => {
      source.value = "MODEL";
      source.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(listIssues.mock.calls.at(-1)![0].query).toEqual({ sourceKind: "MODEL", limit: 50 });
    expect(clear.disabled).toBe(false);
    await act(async () => clear.click());
    expect(listIssues.mock.calls.at(-1)![0].query).toEqual({ limit: 50 });
    expect(clear.disabled).toBe(true);
  });

  it("the Đang mở card sends open=true", async () => {
    const listIssues = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
    await mount(listIssues as never, true);
    const card = [...container.querySelectorAll("button.metric-card")].find((b) => b.textContent?.includes("Đang mở")) as HTMLButtonElement;
    await act(async () => card.click());
    expect(listIssues.mock.calls.at(-1)![0].query).toEqual({ open: true, limit: 50 });
  });
});

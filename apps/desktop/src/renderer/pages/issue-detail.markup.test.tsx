// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { IssueListPage, type IssueListPageApi } from "./issue-list.js";

const P = "11111111-1111-4111-8111-111111111111";
const U = "33333333-3333-4333-8333-333333333333";
const ID = "00000001-1111-4111-8111-111111111111";
const issue = {
  id: ID, projectId: P, revision: 2, status: "IN_PROGRESS", title: "Nứt dầm", assigneeId: U,
  source: { kind: "GENERAL" }, createdAt: "2026-10-18T23:30:00Z",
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

async function mount(createIssue = vi.fn(), addIssueComment = vi.fn(), listIssueActivity = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } })) {
  const api: IssueListPageApi = {
    shared: {
      listIssues: vi.fn().mockResolvedValue({ result: { items: [issue], nextCursor: null } }),
      getIssueFindingStatus: vi.fn(),
      getIssue: vi.fn().mockResolvedValue({ result: issue, etag: '"2"' }),
      createIssue, transitionIssue: vi.fn(), updateIssue: vi.fn(), addIssueComment, listIssueActivity,
    },
    assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() },
  };
  const project = new CurrentProjectStore();
  project.select({ projectId: P, code: "P", name: "P", timezone: "UTC" });
  await act(async () => {
    root.render(<IssueListPage api={api} events={fakeEvents()} bootstrap={{ userId: U }} project={project} />);
  });
}
const byText = (t: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(t))!;
const type = async (el: HTMLElement, v: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("issue detail markup", () => {
  it("selects the layout and renders the detail as a panel with an h2 and a status badge", async () => {
    await mount();
    expect(container.querySelector(".issue-layout.selected")).toBeNull();
    await act(async () => container.querySelector<HTMLElement>("tbody .link-button, tbody button")!.click());
    expect(container.querySelector(".issue-layout.selected")).not.toBeNull();
    const detail = container.querySelector(".issue-layout > section.panel")!;
    expect(detail.querySelector("h2")?.textContent).toBe("Chi tiết issue");
    expect(detail.querySelector("h1")).toBeNull();
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(detail.querySelector(".badge.blue")).not.toBeNull();
    expect(detail.querySelector("label.field textarea")).not.toBeNull();
    expect(detail.querySelector(".button.primary[type=submit]")).not.toBeNull();
  });

  it("shows a posted comment in the timeline after the refresh", async () => {
    const created = { id: "c1", issueId: ID, authorId: U, text: "Đã xem", attachmentRevisionIds: [], createdAt: "2026-10-19T01:00:00Z" };
    const add = vi.fn().mockResolvedValue({ result: created });
    const serverEntry = {
      id: "c1", issueId: ID, at: created.createdAt, actorId: U, kind: "COMMENTED", note: "Đã xem", fromStatus: null, toStatus: null,
      previousAssigneeId: null, newAssigneeId: null, changedFields: [], evidenceRevisionIds: [], repairRevisionId: null,
    };
    const list = vi.fn().mockResolvedValueOnce({ result: { items: [], nextCursor: null } }).mockResolvedValue({ result: { items: [serverEntry], nextCursor: null } });
    await mount(vi.fn(), add, list);
    await act(async () => container.querySelector<HTMLElement>("tbody .link-button, tbody button")!.click());
    expect(container.querySelector(".issue-timeline .thread")).toBeNull();
    const ta = container.querySelector<HTMLTextAreaElement>("form[aria-label='Nội dung bình luận'] textarea")!;
    await type(ta, "Đã xem");
    await act(async () => container.querySelector<HTMLFormElement>("form[aria-label='Nội dung bình luận']")!.requestSubmit());
    expect(container.querySelector(".issue-timeline .thread-item time")).not.toBeNull();
    expect(container.querySelector(".issue-timeline .thread-item p")?.textContent).toBe("Đã xem");
  });
});

describe("issue create markup", () => {
  it("renders label.field fields and a red alert on failure", async () => {
    await mount(vi.fn().mockResolvedValue({ statusCode: 500, error: { code: "INTERNAL" } }));
    await act(async () => byText("Tạo issue").click());
    const form = container.querySelector("form.issue-create-form")!;
    expect(form.querySelectorAll("label.field").length).toBeGreaterThanOrEqual(5);
    expect(form.querySelector(".form-grid")).not.toBeNull();
    expect(form.querySelector(".button.ghost")).not.toBeNull();
    await type(form.querySelector("input")!, "Nứt");
    await act(async () => (form as HTMLFormElement).requestSubmit());
    expect(form.querySelector(".note.red[role=alert]")).not.toBeNull();
  });
});

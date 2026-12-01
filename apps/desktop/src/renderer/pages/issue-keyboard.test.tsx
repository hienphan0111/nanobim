// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { IssueListPage } from "./issue-list.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import type { IssueItem } from "./issue-list-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const U = "33333333-3333-4333-8333-333333333333";
const issue = (id: string, status = "OPEN"): IssueItem => ({
  id, projectId: P, revision: 1, code: `ISS-${id}`, allowedActions: [], attachmentRevisionIds: [],
  status: status as IssueItem["status"], title: `Title ${id}`, assigneeId: U, source: { kind: "GENERAL" },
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

async function setup(items: (query: { status?: string }) => IssueItem[], activity: unknown[] = []) {
  const listIssues = vi.fn(async (p: { query: { status?: string } }) => ({ result: { items: items(p.query), nextCursor: null } }));
  const getIssue = vi.fn(async (p: { path: { issueId: string } }) => ({ result: issue(p.path.issueId) }));
  const api = {
    shared: { listIssues, getIssue, createIssue: vi.fn(), transitionIssue: vi.fn(), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: activity, nextCursor: null } }) },
    assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn(async () => ({ result: { imageUrl: "app://r1" } })) },
  };
  const project = new CurrentProjectStore();
  project.select({ projectId: P, code: "P", name: "P", timezone: "UTC" });
  await act(async () => {
    root.render(<IssueListPage api={api as never} events={fakeEvents()} bootstrap={{ userId: U }} project={project} />);
  });
  // user-event runs outside React's act(): flush the updates and effects of each call before the test asserts,
  // or a loaded machine sees the assertion before the render.
  const raw = userEvent.setup();
  const inAct = <A extends unknown[]>(fn: (...args: A) => Promise<void>) => async (...args: A): Promise<void> => {
    await act(async () => {
      await fn(...args);
    });
  };
  return { listIssues, user: { keyboard: inAct(raw.keyboard), click: inAct(raw.click), selectOptions: inAct(raw.selectOptions) } };
}

const heading = (level: string, text: string) =>
  [...container.querySelectorAll(level)].find((h) => h.textContent === text) as HTMLElement;
const rowButton = (id: string) => container.querySelector<HTMLElement>(`[data-issue-id="${id}"]`)!;

describe("issue keyboard access", () => {
  it("opens a row with Enter, focuses the detail heading, and Esc returns focus to the row", async () => {
    const { user } = await setup(() => [issue("a"), issue("b")]);
    rowButton("b").focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(heading("h2", "Chi tiết issue"));
    await user.keyboard("{Escape}");
    expect(container.querySelector("section[aria-label='Chi tiết issue']")).toBeNull();
    expect(document.activeElement).toBe(rowButton("b"));
  });

  it("opening another row while a detail is open moves focus to the detail heading again", async () => {
    const { user } = await setup(() => [issue("a"), issue("b")]);
    rowButton("a").focus();
    await user.keyboard("{Enter}");
    rowButton("b").focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(heading("h2", "Chi tiết issue"));
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(rowButton("b"));
  });

  it("an Escape that ends an IME composition does not close the detail", async () => {
    const { user } = await setup(() => [issue("a")]);
    rowButton("a").focus();
    await user.keyboard("{Enter}");
    const h = heading("h2", "Chi tiết issue");
    act(() => {
      h.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }));
    });
    expect(container.querySelector("section[aria-label='Chi tiết issue']")).not.toBeNull();
  });

  it("'Đóng' returns focus to the row", async () => {
    const { user } = await setup(() => [issue("a")]);
    rowButton("a").focus();
    await user.keyboard("{Enter}");
    await user.click(container.querySelector("button[aria-label='Đóng']")!);
    expect(document.activeElement).toBe(rowButton("a"));
  });

  it("changing a filter by keyboard reloads the list, and a vanished row sends focus to the list heading", async () => {
    const { user, listIssues } = await setup((q) => (q.status === "CLOSED" ? [] : [issue("a")]));
    rowButton("a").focus();
    await user.keyboard("{Enter}");
    const select = container.querySelector<HTMLSelectElement>("#issue-list-status")!;
    select.focus();
    const before = listIssues.mock.calls.length;
    await user.selectOptions(select, "CLOSED");
    expect(listIssues.mock.calls.length).toBeGreaterThan(before);
    expect(rowButton("a")).toBeNull();
    heading("h2", "Chi tiết issue").focus();
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(heading("h1", "Quản lý Issues"));
  });

  it("opens a board card with Enter and Esc returns focus to the same card", async () => {
    const { user } = await setup(() => [issue("a")]);
    await user.click([...container.querySelectorAll("button")].find((b) => b.textContent === "Bảng")!);
    const card = container.querySelector<HTMLElement>(".issue-board-card[data-issue-id='a']")!;
    card.focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(heading("h2", "Chi tiết issue"));
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(container.querySelector(".issue-board-card[data-issue-id='a']"));
  });

  it("Esc in the evidence dialog closes only the dialog and returns focus to its thumbnail", async () => {
    const { user } = await setup(() => [issue("a")], [{
      id: "e1", issueId: "a", at: "2026-12-01T00:00:01Z", actorId: U, kind: "COMMENTED", note: "",
      fromStatus: null, toStatus: null, previousAssigneeId: null, newAssigneeId: null, changedFields: [],
      evidenceRevisionIds: ["r1"], repairRevisionId: null,
    }]);
    rowButton("a").focus();
    await user.keyboard("{Enter}");
    const thumb = container.querySelector<HTMLElement>(".thread-item button")!;
    await user.click(thumb);
    expect(container.querySelector("[role=dialog]")).not.toBeNull();
    await user.keyboard("{Escape}");
    expect(container.querySelector("[role=dialog]")).toBeNull();
    expect(container.querySelector("section[aria-label='Chi tiết issue']")).not.toBeNull();
    expect(document.activeElement).toBe(thumb);
  });
});

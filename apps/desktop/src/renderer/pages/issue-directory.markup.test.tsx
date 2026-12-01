// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { IssueListPage, type IssueListPageApi } from "./issue-list.js";

const P = "11111111-1111-4111-8111-111111111111";
const ME = "33333333-3333-4333-8333-333333333333";
const GONE = "99999999-9999-4999-8999-999999999999";
const ID = "00000001-1111-4111-8111-111111111111";
const mk = (n: number, kind: string, assigneeId: string) => ({
  id: `0000000${n}-1111-4111-8111-111111111111`, projectId: P, revision: 2, code: `ISS-1${n}`, status: "OPEN", title: `T${n}`,
  assigneeId, createdBy: GONE, source: { kind }, createdAt: "2026-10-18T23:30:00Z", allowedActions: [], attachmentRevisionIds: [],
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

async function mount(members: { userId: string; displayName: string; roles: string[]; active: boolean }[], items = [mk(1, "GENERAL", GONE)]) {
  const detail = { ...items[0]!, id: ID };
  const api = {
    shared: {
      listIssues: vi.fn().mockResolvedValue({ result: { items, nextCursor: null } }),
      getIssue: vi.fn().mockResolvedValue({ result: detail, etag: '"2"' }),
      listMembers: vi.fn().mockResolvedValue({ result: { items: members.map((x) => ({ ...x, revision: 1 })), nextCursor: null } }),
      getIssueFindingStatus: vi.fn(), createIssue: vi.fn(), transitionIssue: vi.fn(), updateIssue: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }),
    },
    assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() },
  } as unknown as IssueListPageApi;
  const project = new CurrentProjectStore();
  project.select({ projectId: P, code: "P", name: "P", timezone: "UTC" });
  await act(async () => {
    root.render(<IssueListPage api={api} events={fakeEvents()} bootstrap={{ userId: ME }} project={project} />);
  });
  await act(async () => {});
}
const open = async () => {
  await act(async () => container.querySelector<HTMLButtonElement>("tbody .link-button")!.click());
  await act(async () => {});
};
const has = (text: string) => (container.textContent ?? "").includes(text);
const hasButton = (text: string) => [...container.querySelectorAll("button")].some((b) => b.textContent?.includes(text));

describe("issue list and detail with the member directory", () => {
  it("renders code, names, source labels and an unknown-user tooltip", async () => {
    await mount(
      [{ userId: ME, displayName: "Minh", roles: ["PROJECT_MANAGER"], active: true }],
      [mk(1, "MODEL", ME), mk(2, "DOCUMENT", GONE), mk(3, "GENERAL", ME)],
    );
    const rows = [...container.querySelectorAll("tbody tr")];
    expect(rows.map((r) => r.querySelector(".issue-code")?.textContent)).toEqual(["ISS-11", "ISS-12", "ISS-13"]);
    expect(rows[0]!.textContent).toContain("Mô hình");
    expect(rows[1]!.textContent).toContain("Hồ sơ");
    expect(rows[2]!.textContent).toContain("Chung");
    expect(rows[0]!.querySelector(".issue-assignee")?.textContent).toBe("Minh");
    const gone = rows[1]!.querySelector(".issue-assignee span");
    expect(gone?.textContent).toBe("Người dùng đã rời dự án");
    expect(gone?.getAttribute("title")).toBe("99999999");
    expect(container.textContent).not.toContain(ME);
  });

  it("detail shows the code and names for assignee and creator", async () => {
    await mount([{ userId: ME, displayName: "Minh", roles: ["PROJECT_MANAGER"], active: true }], [mk(1, "GENERAL", ME)]);
    await open();
    const meta = container.querySelector(".issue-meta")!;
    expect(meta.textContent).toContain("ISS-11");
    expect(meta.textContent).toContain("Minh");
    expect(meta.textContent).toContain("Người dùng đã rời dự án");
    expect(meta.textContent).not.toContain(GONE);
  });

  it("VIEWER sees no create, edit or comment form", async () => {
    await mount([{ userId: ME, displayName: "Minh", roles: ["VIEWER"], active: true }]);
    await open();
    expect(hasButton("Tạo issue")).toBe(false);
    expect(hasButton("Sửa")).toBe(false);
    expect(container.querySelector("section[aria-label='Bình luận']")).toBeNull();
  });

  it("ENGINEER sees the comment form but neither create nor edit", async () => {
    await mount([{ userId: ME, displayName: "Minh", roles: ["ENGINEER"], active: true }]);
    await open();
    expect(hasButton("Tạo issue")).toBe(false);
    expect(hasButton("Sửa")).toBe(false);
    expect(container.querySelector("section[aria-label='Bình luận']")).not.toBeNull();
  });

  it("a user absent from the directory keeps all three", async () => {
    await mount([{ userId: GONE, displayName: "Khác", roles: ["VIEWER"], active: true }]);
    await open();
    expect(hasButton("Tạo issue")).toBe(true);
    expect(hasButton("Sửa")).toBe(true);
    expect(container.querySelector("section[aria-label='Bình luận']")).not.toBeNull();
    expect(has("Khác")).toBe(true);
  });
});

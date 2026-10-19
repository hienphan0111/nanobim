import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { formatCreatedAt, IssueListPage, IssueTable, statusLabel } from "./issue-list.js";
import type { IssueItem } from "./issue-list-controller.js";

const base: IssueItem = {
  id: "i1",
  projectId: "p",
  revision: 1,
  status: "OPEN",
  title: "Nứt tường",
  assigneeId: "u",
  source: { kind: "MODEL" },
  createdAt: "2026-10-18T23:30:00Z",
};

describe("issue list markup", () => {
  it("prompts to select a project, links to project-management and makes no call", () => {
    const api = { shared: { listIssues: vi.fn() } };
    const html = renderToStaticMarkup(
      <IssueListPage api={api as never} bootstrap={{ userId: "u" } as never} project={new CurrentProjectStore()} />,
    );
    expect(html).toContain("Chọn dự án");
    expect(html).toContain('href="#/project-management"');
    expect(api.shared.listIssues).not.toHaveBeenCalled();
  });

  it("renders a text label for every status and keeps unknown codes raw", () => {
    const statuses = ["OPEN", "TRIAGED", "IN_PROGRESS", "RESOLVED_PENDING_CHECK", "CLOSED", "REOPENED", "WEIRD"];
    const html = renderToStaticMarkup(
      <IssueTable items={statuses.map((status, n) => ({ ...base, id: `i${n}`, status: status as never }))} timezone="UTC" />,
    );
    for (const s of statuses) expect(html).toContain(statusLabel(s));
    expect(html).toContain("WEIRD (Không xác định)");
    expect(html).toContain("Đã đóng");
  });

  it("formats createdAt in the project timezone", () => {
    expect(formatCreatedAt("2026-10-18T23:30:00Z", "Asia/Ho_Chi_Minh")).toBe("19/10/2026");
    expect(formatCreatedAt("2026-10-18T23:30:00Z", "UTC")).toBe("18/10/2026");
    const html = renderToStaticMarkup(<IssueTable items={[base]} timezone="Asia/Ho_Chi_Minh" />);
    expect(html).toContain("19/10/2026");
  });
});

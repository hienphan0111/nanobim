import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { formatCreatedAt, IssueListPage, IssueTable } from "./issue-list.js";
import type { IssueItem } from "./issue-list-controller.js";
import { Notice } from "../ui/components.js";
import { Icon } from "../ui/icons.js";

const base: IssueItem = {
  id: "i1",
  projectId: "p",
  revision: 1,
  code: "ISS-1",
  allowedActions: [],
  attachmentRevisionIds: [],
  status: "OPEN",
  title: "Nứt tường",
  assigneeId: "u",
  source: { kind: "MODEL" },
  createdAt: "2026-10-18T23:30:00Z",
};

describe("issue list markup", () => {
  it("prompts to select a project, links to project-management and makes no call", () => {
    const api = { shared: { listIssues: vi.fn(), getIssue: vi.fn(), createIssue: vi.fn(), transitionIssue: vi.fn(), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) }, assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() } };
    const html = renderToStaticMarkup(
      <IssueListPage api={api} events={{ subscribe: vi.fn(), resync: vi.fn(), disposeAll: vi.fn() }} bootstrap={{ userId: "u" }} project={new CurrentProjectStore()} />,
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
    for (const label of ["Mở", "Đã phân loại", "Đang xử lý", "Đã xử lý, chờ kiểm tra", "Đã đóng", "Mở lại"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("WEIRD (Không xác định)");
    expect(html).toContain("Đã đóng");
  });

  it("formats createdAt in the project timezone", () => {
    expect(formatCreatedAt("2026-10-18T23:30:00Z", "Asia/Ho_Chi_Minh")).toBe("19/10/2026");
    expect(formatCreatedAt("2026-10-18T23:30:00Z", "UTC")).toBe("18/10/2026");
    const html = renderToStaticMarkup(<IssueTable items={[base]} timezone="Asia/Ho_Chi_Minh" />);
    expect(html).toContain("19/10/2026");
  });

  it("renders severity badge, due date, overdue class and a dash for a null due date", () => {
    const html = renderToStaticMarkup(
      <IssueTable
        items={[
          { ...base, id: "a", severity: "HIGH", dueDate: "2000-01-02" },
          { ...base, id: "b", severity: "LOW", dueDate: null },
        ]}
        timezone="Asia/Ho_Chi_Minh"
      />,
    );
    expect(html).toContain("Mức độ");
    expect(html).toContain("Hạn xử lý");
    expect(html).toContain("Cao");
    expect(html).toContain("Thấp");
    expect(html).toContain('<td class="issue-due overdue">02/01/2000 <span class="overdue-mark">');
    expect(html).toContain("Quá hạn</span>");
    expect(html.match(/overdue-mark/g)).toHaveLength(1);
    expect(html).toContain('<td class="issue-due">—</td>');
  });

  it("the green notice is a status with a success icon, not a warning", () => {
    const html = renderToStaticMarkup(<Notice tone="green">ok</Notice>);
    expect(html).toContain('class="note green" role="status"');
    expect(html).toContain(renderToStaticMarkup(<Icon name="check-circle" />));
    expect(html).not.toContain(renderToStaticMarkup(<Icon name="alert" />));
  });
});

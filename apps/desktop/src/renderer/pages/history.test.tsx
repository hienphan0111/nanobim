import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { formatOccurredAt, HistoryPage, HistoryTimeline } from "./history.js";
import type { AuditItem } from "./history-controller.js";

describe("history markup", () => {
  it("prompts to select a project and makes no call", () => {
    const api = { shared: { readAudit: vi.fn() } };
    const html = renderToStaticMarkup(<HistoryPage api={api} project={new CurrentProjectStore()} />);
    expect(html).toContain("Chọn dự án");
    expect(api.shared.readAudit).not.toHaveBeenCalled();
  });

  it("shows 2026-10-20 for 17:30Z in Asia/Ho_Chi_Minh", () => {
    expect(formatOccurredAt("2026-10-19T17:30:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-10-20 00:30:00");
    expect(formatOccurredAt("2026-10-19T17:30:00Z", "UTC")).toBe("2026-10-19 17:30:00");
  });

  it("renders server strings verbatim", () => {
    const item: AuditItem = {
      id: "e1",
      projectId: "p",
      actorId: "actor-1",
      action: "weird.Action",
      entityId: "ent-1",
      entityRevision: 7,
      outcome: "ODD_OUTCOME",
      correlationId: "corr-1",
      occurredAt: "2026-10-19T17:30:00Z",
    };
    const html = renderToStaticMarkup(<HistoryTimeline items={[item]} timezone="Asia/Ho_Chi_Minh" />);
    for (const s of ["weird.Action", "ODD_OUTCOME", "actor-1", "ent-1", ">7<", "corr-1", "2026-10-20"]) {
      expect(html).toContain(s);
    }
  });
});

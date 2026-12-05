import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createInbox } from "@mach-bim/settings-core";
import { Ready } from "../App.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { inboxMessages } from "../messages.js";
import { InboxView, refreshOnIssueEvents } from "./InboxPanel.js";
import type { InboxViewState } from "./inbox-controller.js";

const note = (id: string, readAt: string | null) => ({
  id,
  eventId: `e-${id}`,
  recipientId: "u1",
  projectId: `proj-${id}`,
  type: "issue.assigned" as const,
  createdAt: "2026-01-01T00:00:00Z",
  readAt,
});
const noop = () => undefined;
const render = (view: Partial<InboxViewState["inbox"]>, open = true, error: string | null = null, timeZone = "Asia/Ho_Chi_Minh") =>
  renderToStaticMarkup(
    <InboxView
      view={{ inbox: { ...createInbox(), ...view }, projectNames: {}, denied: false, loading: false, acking: [], error }}
      timeZone={timeZone}
      open={open}
      onToggle={noop}
      onLoadMore={noop}
      onReload={noop}
      onAck={noop}
    />,
  );

describe("InboxView", () => {
  it.each([
    ["Asia/Tokyo", "2026-10-25 09:00:00"],
    ["Asia/Ho_Chi_Minh", "2026-10-25 07:00:00"],
  ])("formats createdAt in %s and keeps the raw ISO", (zone, text) => {
    const html = render({ items: [{ ...note("a", null), createdAt: "2026-10-25T00:00:00Z" }] }, true, null, zone);
    expect(html).toContain(`<time dateTime="2026-10-25T00:00:00Z">${text}</time>`);
  });

  it("shows an invalid createdAt unchanged and falls back from a bad zone", () => {
    expect(render({ items: [{ ...note("a", null), createdAt: "not-a-date" }] })).toContain(">not-a-date</time>");
    expect(render({ items: [{ ...note("a", null), createdAt: "2026-10-25T00:00:00Z" }] }, true, null, "Mars/Base")).toContain("2026-10-25 07:00:00");
  });

  it("offers reload after a failed first page without claiming the inbox is empty", () => {
    const html = render({}, true, "DEADLINE_EXCEEDED");
    expect(html).toContain("Tải lại");
    expect(html).toContain("role=\"alert\"");
    expect(html).not.toContain("Không có thông báo.");
    expect(html).not.toContain("Danh sách thông báo đã thay đổi");
  });

  it("shows the unread count, items, per-item action and load more", () => {
    const html = render({ items: [note("a", null), note("b", "2026-01-02T00:00:00Z")], nextCursor: "c" });
    expect(html).toContain("Thông báo (1 chưa đọc)");
    expect(html).not.toContain("proj-a");
    expect(html).not.toContain("issue.assigned");
    expect(html).toContain("Chưa đọc");
    expect(html).toContain("Đã đọc");
    expect(html.match(/Đánh dấu đã đọc/g)).toHaveLength(1);
    expect(html).toContain("Tải thêm");
  });

  it("hides load more when nextCursor is null and renders nothing when closed", () => {
    expect(render({ items: [note("a", null)], nextCursor: null })).not.toContain("Tải thêm");
    expect(render({ items: [note("a", null)] }, false)).not.toContain("Một issue");
  });

  it("renders the reload button instead of load more when a reload is needed", () => {
    const html = render({ needsReload: true, nextCursor: "c" });
    expect(html).toContain("Tải lại");
    expect(html).not.toContain("Tải thêm");
  });
});

describe("signed-out shell", () => {
  it("renders no inbox and makes no bridge call", () => {
    const getNotifications = vi.fn();
    vi.stubGlobal("window", { machBim: { shared: { getNotifications } }, location: { hash: "" } });
    const html = renderToStaticMarkup(
      <Ready
        route="issues"
        initial={{
          bridgeVersion: 1,
          specVersion: "2.2",
          rendererSessionId: "s",
          authState: "SIGNED_OUT",
          userId: null,
          agentState: "OFFLINE", agentBuildHash: null,
          enabledMethods: [],
        }}
      />,
    );
    vi.unstubAllGlobals();
    expect(html).not.toContain("Thông báo");
    expect(getNotifications).not.toHaveBeenCalled();
  });
});

describe("notification sentences", () => {
  const rich = (type: string) => ({ ...note("a", null), type, issueCode: "ISS-12", issueTitle: "Rò rỉ ống" }) as never;
  const view = (items: unknown[], projectNames: Record<string, string>) =>
    renderToStaticMarkup(
      <InboxView
        view={{ inbox: { ...createInbox(), items: items as never }, projectNames, denied: false, loading: false, acking: [], error: null }}
        timeZone="Asia/Ho_Chi_Minh"
        open
        onToggle={noop}
        onLoadMore={noop}
        onReload={noop}
        onAck={noop}
        onOpen={noop}
      />,
    );
  it("offers to open the issue of an issue.unassigned row", () => {
    const issueId = "00000000-0000-4000-8000-000000000009";
    const html = view([{ ...note("a", null), type: "issue.unassigned", issueCode: "ISS-12", issueTitle: "Rò rỉ ống", issueId }], {});
    expect(html).toContain("ISS-12 “Rò rỉ ống” đã được giao cho người khác");
    expect(html).toContain(inboxMessages.open);
  });
  it.each([
    ["issue.assigned", "ISS-12 “Rò rỉ ống” được giao cho bạn"],
    ["issue.submitted", "ISS-12 “Rò rỉ ống” đã được gửi chờ duyệt"],
    ["issue.closed", "ISS-12 “Rò rỉ ống” đã được đóng"],
    ["issue.reopened", "ISS-12 “Rò rỉ ống” đã được mở lại"],
    ["issue.commented", "ISS-12 “Rò rỉ ống” có bình luận mới"],
    ["issue.unassigned", "ISS-12 “Rò rỉ ống” đã được giao cho người khác"],
  ])("renders %s with code, title and project name", (type, sentence) => {
    const html = view([rich(type)], { "proj-a": "Tòa nhà A" });
    expect(html).toContain(sentence);
    expect(html).toContain("Dự án: Tòa nhà A");
    expect(html).not.toContain(type);
  });

  it("never renders the raw code of an unknown type", () => {
    const html = view([{ ...note("a", null), type: "issue.exploded" }], {});
    expect(html).toContain("Bạn có một thông báo mới.");
    expect(html).not.toContain("issue.exploded");
  });
});

describe("refreshOnIssueEvents", () => {
  const P = "00000000-0000-4000-8000-000000000003";
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("refreshes on an issue event of the project, and resubscribes and refreshes after a gap", async () => {
    const events = fakeEvents();
    const refresh = vi.fn().mockResolvedValue(undefined);
    const dispose = refreshOnIssueEvents(events, P, { refresh });
    await flush();
    events.emit({ eventId: "a", type: "document.updated", projectId: P });
    expect(refresh).not.toHaveBeenCalled();
    events.emit({ eventId: "b", type: "issue.assigned", projectId: P });
    events.emit({ eventId: "c", type: "issue.commented", projectId: P });
    expect(refresh).toHaveBeenCalledTimes(2);
    events.gap();
    expect(refresh).toHaveBeenCalledTimes(3);
    await flush();
    expect(events.subscribe).toHaveBeenCalledTimes(2);
    events.emit({ eventId: "d", type: "issue.transitioned", projectId: P });
    expect(refresh).toHaveBeenCalledTimes(4);
    dispose();
    expect(events.unsubscribes[1]).toHaveBeenCalledTimes(1);
  });
});

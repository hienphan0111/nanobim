import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createInbox } from "@mach-bim/settings-core";
import { Ready } from "../App.js";
import { InboxView } from "./InboxPanel.js";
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
      view={{ inbox: { ...createInbox(), ...view }, loading: false, acking: [], error }}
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
    expect(html).toContain("proj-a");
    expect(html).toContain("issue.assigned");
    expect(html).toContain("Chưa đọc");
    expect(html).toContain("Đã đọc");
    expect(html.match(/Đánh dấu đã đọc/g)).toHaveLength(1);
    expect(html).toContain("Tải thêm");
  });

  it("hides load more when nextCursor is null and renders nothing when closed", () => {
    expect(render({ items: [note("a", null)], nextCursor: null })).not.toContain("Tải thêm");
    expect(render({ items: [note("a", null)] }, false)).not.toContain("proj-a");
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

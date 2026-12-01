// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createInbox } from "@mach-bim/settings-core";
import { InboxView } from "./InboxPanel.js";
import type { InboxViewState } from "./inbox-controller.js";
import { inboxMessages as m } from "../messages.js";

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
function render(inbox: Partial<InboxViewState["inbox"]>, error: string | null = null): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = renderToStaticMarkup(
    <InboxView
      view={{ inbox: { ...createInbox(), ...inbox }, projectNames: {}, denied: false, loading: false, acking: [], error }}
      timeZone="Asia/Ho_Chi_Minh"
      open
      onToggle={noop}
      onLoadMore={noop}
      onReload={noop}
      onAck={noop}
    />,
  );
  return el;
}

describe("InboxView markup", () => {
  it("renders an unread item with type, project, time, marker and mark-read link button", () => {
    const el = render({ items: [note("a", null)] });
    const item = el.querySelector(".notification-item");
    expect(item?.textContent).toContain("Một issue được giao cho bạn");
    expect(item?.textContent).not.toContain("issue.assigned");
    expect(item?.textContent).not.toContain("proj-a");
    expect(item?.querySelector("time")?.getAttribute("datetime")).toBe("2026-01-01T00:00:00Z");
    expect(item?.querySelector(".notification-dot")?.getAttribute("aria-hidden")).toBe("true");
    expect(item?.textContent).toContain(m.unreadLabel);
    expect(item?.querySelector("button.link-button")?.textContent).toBe(m.markRead);
  });

  it("renders a read item without marker or mark-read button", () => {
    const el = render({ items: [note("a", "2026-01-02T00:00:00Z")] });
    expect(el.querySelector(".notification-dot")).toBeNull();
    expect(el.querySelector("button.link-button")).toBeNull();
    expect(el.querySelector(".notification-item")?.textContent).toContain(m.read);
  });

  it("renders EmptyState for an empty inbox", () => {
    expect(render({}).querySelector(".empty-state")?.textContent).toContain(m.empty);
  });

  it("renders a load error as a red alert notice", () => {
    const el = render({}, "boom");
    expect(el.querySelector(".note.red[role=alert]")?.textContent).toContain("boom");
    expect(el.querySelector(".empty-state")).toBeNull();
  });
});

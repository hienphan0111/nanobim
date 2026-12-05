import { describe, expect, it, vi } from "vitest";
import { unreadLoadedCount } from "@mach-bim/settings-core";
import { InboxController } from "./inbox-controller.js";

const uuid = (n: string) => `00000000-0000-4000-8000-00000000000${n}`;
const IDS: Record<string, string> = { a: uuid("a"), b: uuid("b"), z: uuid("c") };
const note = (id: string, readAt: string | null = null) => ({
  id: IDS[id]!,
  eventId: uuid("1"),
  recipientId: uuid("2"),
  projectId: uuid("3"),
  type: "issue.assigned",
  createdAt: "2026-01-01T00:00:00Z",
  readAt,
});
const page = (ids: string[], nextCursor: string | null, snapshotToken = "s1") => ({
  result: { items: ids.map((i) => note(i)), nextCursor, snapshotToken },
});
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function setup() {
  const getNotifications = vi.fn();
  const ackNotification = vi.fn();
  const getProject = vi.fn().mockResolvedValue({ result: { name: "Tòa nhà A", code: "P-A", timezone: "Asia/Ho_Chi_Minh" } });
  const getIssue = vi.fn();
  const openIssue = vi.fn();
  let n = 0;
  const c = new InboxController(
    // Test double for the bridge methods the controller uses.
    { shared: { getNotifications, ackNotification, getProject, getIssue } },
    () => `intent-${++n}`,
    { openIssue },
  );
  return { c, getNotifications, ackNotification, getProject, getIssue, openIssue };
}

describe("InboxController", () => {
  it("retries a failed first page and a failed reload explicitly", async () => {
    const { c, getNotifications } = setup();
    getNotifications.mockResolvedValueOnce({ error: { code: "DEADLINE_EXCEEDED" } });
    await c.open();
    expect(c.getState().loading).toBe(false);
    expect(c.getState().error).toBe("DEADLINE_EXCEEDED");
    getNotifications.mockRejectedValueOnce(new Error("offline"));
    await c.reload();
    expect(c.getState().error).toBe("REQUEST_FAILED");
    getNotifications.mockResolvedValueOnce(page(["a"], null));
    await c.reload();
    expect(c.getState().error).toBeNull();
    expect(c.getState().inbox.items.map((i) => i.id)).toEqual([IDS.a]);
    expect(getNotifications.mock.calls.map(([payload]) => payload)).toEqual([
      { query: { limit: 50 } }, { query: { limit: 50 } }, { query: { limit: 50 } },
    ]);
  });

  it("rejects an ack for a different notification and preserves the retry intent", async () => {
    const { c, getNotifications, ackNotification } = setup();
    getNotifications.mockResolvedValueOnce(page(["a", "b"], null));
    await c.open();
    ackNotification.mockResolvedValueOnce({ result: note("b", "2026-01-02T00:00:00Z") });
    await c.ack(IDS.a!);
    expect(unreadLoadedCount(c.getState().inbox)).toBe(2);
    expect(c.getState().error).toBe("invalidNotification");
    ackNotification.mockResolvedValueOnce({ result: note("a", "2026-01-02T00:00:00Z") });
    await c.ack(IDS.a!);
    expect(ackNotification.mock.calls[1]![1]).toEqual(ackNotification.mock.calls[0]![1]);
    expect(unreadLoadedCount(c.getState().inbox)).toBe(1);
  });

  it("ignores an ack response after disposal without notifying subscribers", async () => {
    const { c, getNotifications, ackNotification } = setup();
    getNotifications.mockResolvedValueOnce(page(["a"], null));
    await c.open();
    const d = deferred<unknown>();
    ackNotification.mockReturnValueOnce(d.promise);
    const ack = c.ack(IDS.a!);
    const before = c.getState();
    const listener = vi.fn();
    c.subscribe(listener);
    c.dispose();
    d.resolve({ result: note("a", "2026-01-02T00:00:00Z") });
    await ack;
    expect(c.getState()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it("opens once with limit 50 and echoes nextCursor on load more", async () => {
    const { c, getNotifications } = setup();
    getNotifications.mockResolvedValueOnce(page(["a"], "cur1")).mockResolvedValueOnce(page(["b"], null));
    await c.open();
    await c.open();
    expect(getNotifications).toHaveBeenCalledTimes(1);
    expect(getNotifications.mock.calls[0]![0]).toEqual({ query: { limit: 50 } });
    await c.loadMore();
    expect(getNotifications.mock.calls[1]![0]).toEqual({ query: { limit: 50, cursor: "cur1" } });
    expect(c.getState().inbox.nextCursor).toBeNull();
    await c.loadMore();
    expect(getNotifications).toHaveBeenCalledTimes(2);
    expect(c.getState().inbox.items.map((i) => i.id)).toEqual([IDS.a, IDS.b]);
  });

  it("reuses the intentId on retry and uses a new one for the next click", async () => {
    const { c, getNotifications, ackNotification } = setup();
    getNotifications.mockResolvedValueOnce(page(["a", "b"], null));
    await c.open();
    ackNotification.mockResolvedValueOnce({ error: { code: "DEADLINE_EXCEEDED" } });
    ackNotification.mockResolvedValueOnce({ result: note("a", "2026-01-02T00:00:00Z") });
    ackNotification.mockResolvedValueOnce({ result: note("b", "2026-01-02T00:00:00Z") });
    await c.ack(IDS.a!);
    expect(c.getState().error).toBe("DEADLINE_EXCEEDED");
    expect(unreadLoadedCount(c.getState().inbox)).toBe(2);
    await c.ack(IDS.a!);
    await c.ack(IDS.b!);
    const calls = ackNotification.mock.calls;
    expect(calls[0]![0]).toEqual({ path: { notificationId: IDS.a } });
    expect(calls[0]![1]).toEqual({ intentId: "intent-1" });
    expect(calls[1]![1]).toEqual({ intentId: "intent-1" });
    expect(calls[2]![1]).toEqual({ intentId: "intent-2" });
    expect(unreadLoadedCount(c.getState().inbox)).toBe(0);
  });

  it("sends one request for a double click and marks read only from the response", async () => {
    const { c, getNotifications, ackNotification } = setup();
    getNotifications.mockResolvedValueOnce(page(["a", "b"], null));
    await c.open();
    const d = deferred<unknown>();
    ackNotification.mockReturnValueOnce(d.promise);
    const first = c.ack(IDS.a!);
    const second = c.ack(IDS.a!);
    expect(unreadLoadedCount(c.getState().inbox)).toBe(2);
    d.resolve({ result: note("a", "2026-01-02T00:00:00Z") });
    await Promise.all([first, second]);
    expect(ackNotification).toHaveBeenCalledTimes(1);
    expect(unreadLoadedCount(c.getState().inbox)).toBe(1);
    expect(c.getState().acking).toEqual([]);
  });

  it("does not mark read when the ack result has no readAt", async () => {
    const { c, getNotifications, ackNotification } = setup();
    getNotifications.mockResolvedValueOnce(page(["a"], null));
    await c.open();
    ackNotification.mockResolvedValueOnce({ result: note("a") });
    await c.ack(IDS.a!);
    expect(unreadLoadedCount(c.getState().inbox)).toBe(1);
  });

  it("sets needsReload and drops items on an invalid page, then reloads explicitly", async () => {
    const { c, getNotifications } = setup();
    getNotifications.mockResolvedValueOnce(page(["a"], "cur1"));
    await c.open();
    getNotifications.mockResolvedValueOnce({ result: { items: [{ id: "x" }], nextCursor: null } });
    await c.loadMore();
    expect(c.getState().inbox.needsReload).toBe(true);
    expect(c.getState().inbox.items).toEqual([]);
    await c.loadMore();
    expect(getNotifications).toHaveBeenCalledTimes(2);
    getNotifications.mockResolvedValueOnce(page(["z"], null, "s2"));
    await c.reload();
    expect(getNotifications.mock.calls[2]![0]).toEqual({ query: { limit: 50 } });
    expect(c.getState().inbox.needsReload).toBe(false);
    expect(c.getState().inbox.items.map((i) => i.id)).toEqual([IDS.z]);
  });

  it("sets needsReload when the snapshot token changes", async () => {
    const { c, getNotifications } = setup();
    getNotifications.mockResolvedValueOnce(page(["a"], "cur1", "s1"));
    await c.open();
    getNotifications.mockResolvedValueOnce(page(["b"], null, "s2"));
    await c.loadMore();
    expect(c.getState().inbox.needsReload).toBe(true);
    expect(c.getState().inbox.items).toEqual([]);
  });

  it("ignores responses that arrive after dispose", async () => {
    const { c, getNotifications, ackNotification } = setup();
    const d = deferred<unknown>();
    getNotifications.mockReturnValueOnce(d.promise);
    const opening = c.open();
    const before = c.getState();
    c.dispose();
    d.resolve(page(["a"], null));
    await opening;
    expect(c.getState()).toBe(before);
    await c.ack(IDS.a!);
    expect(ackNotification).not.toHaveBeenCalled();
  });

  it("refreshes page 1 on demand and resolves project names", async () => {
    const { c, getNotifications, getProject } = setup();
    getNotifications.mockResolvedValueOnce(page(["a"], null));
    await c.open();
    await vi.waitFor(() => expect(c.getState().projectNames[uuid("3")]).toBe("Tòa nhà A"));
    getNotifications.mockResolvedValueOnce(page(["b", "a"], null));
    await c.refresh();
    expect(c.getState().inbox.items.map((i) => i.id)).toEqual([IDS.b, IDS.a]);
    expect(unreadLoadedCount(c.getState().inbox)).toBe(2);
    expect(getProject).toHaveBeenCalledTimes(1);
  });

  describe("openNotification", () => {
    const issueId = uuid("9");
    const withIssue = async (s: ReturnType<typeof setup>) => {
      s.getNotifications.mockResolvedValueOnce({ result: { items: [{ ...note("a"), issueId }], nextCursor: null, snapshotToken: "s1" } });
      await s.c.open();
      s.ackNotification.mockResolvedValue({ result: { ...note("a", "2026-01-02T00:00:00Z"), issueId } });
    };

    it("acks, checks access with getIssue, then opens", async () => {
      const s = setup();
      await withIssue(s);
      s.getIssue.mockResolvedValue({ result: { id: issueId } });
      await s.c.openNotification(IDS.a!);
      expect(s.ackNotification).toHaveBeenCalledTimes(1);
      expect(s.getIssue).toHaveBeenCalledWith({ path: { projectId: uuid("3"), issueId } });
      expect(s.openIssue).toHaveBeenCalledWith(expect.objectContaining({ projectId: uuid("3"), issueId }));
      expect(s.c.getState().denied).toBe(false);
    });

    it.each([403, 404])("a %s from getIssue shows the permission message and opens nothing", async (statusCode) => {
      const s = setup();
      await withIssue(s);
      s.getIssue.mockResolvedValue({ statusCode, error: { code: "X" } });
      await s.c.openNotification(IDS.a!);
      expect(s.ackNotification).toHaveBeenCalledTimes(1);
      expect(s.c.getState().denied).toBe(true);
      expect(s.openIssue).not.toHaveBeenCalled();
    });

    it("a 403 from getProject also opens nothing", async () => {
      const s = setup();
      await withIssue(s);
      s.getProject.mockResolvedValue({ statusCode: 403, error: { code: "FORBIDDEN" } });
      await s.c.openNotification(IDS.a!);
      expect(s.c.getState().denied).toBe(true);
      expect(s.getIssue).not.toHaveBeenCalled();
      expect(s.openIssue).not.toHaveBeenCalled();
    });
  });
});

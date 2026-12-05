import { describe, expect, it, vi } from "vitest";
import { IssueDetailController, type IssueDto } from "./issue-detail-controller.js";

const P = "p1";
const I = "i1";
const dto = (over: Partial<IssueDto> = {}): IssueDto => ({
  id: I,
  projectId: P,
  revision: 3,
  code: "ISS-1",
  allowedActions: [],
  attachmentRevisionIds: [],
  status: "OPEN",
  title: "t",
  assigneeId: "u",
  source: { kind: "MODEL" },
  createdAt: "2026-10-18T23:30:00Z",
  ...over,
});
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const make = () => {
  const getIssue = vi.fn();
  return { getIssue, c: new IssueDetailController({ shared: { getIssue } }, P, I) };
};

describe("IssueDetailController", () => {
  it("adopts the mutation DTO and opaque ETag and drops an older pending read", async () => {
    const { c, getIssue } = make();
    const read = deferred();
    getIssue.mockReturnValue(read.promise);
    const pending = c.load();
    const updated = dto({ revision: 4, title: "updated" });
    c.applyIssue(updated, 'W/"mutation-token"');
    read.resolve({ result: dto(), etag: '"old"' });
    await pending;
    expect(c.getState()).toMatchObject({ status: "ready", issue: updated, etag: 'W/"mutation-token"' });
    expect(c.ifMatch()).toEqual({ "If-Match": 'W/"mutation-token"' });
  });

  it("clears the previous ETag when a mutation response has none", async () => {
    const { c, getIssue } = make();
    getIssue.mockResolvedValue({ result: dto(), etag: '"old"' });
    await c.load();
    c.applyIssue(dto({ revision: 4 }));
    expect(c.ifMatch()).toBeUndefined();
    expect(c.getState().etag).toBeNull();
  });

  it("keeps the etag byte for byte and calls getIssue with the ids", async () => {
    const { c, getIssue } = make();
    getIssue.mockResolvedValue({ result: dto(), etag: 'W/"abc"' });
    await c.load();
    expect(getIssue).toHaveBeenCalledWith({ path: { projectId: P, issueId: I } });
    expect(c.ifMatch()).toEqual({ "If-Match": 'W/"abc"' });
    expect(c.getState()).toMatchObject({ status: "ready", etag: 'W/"abc"' });
  });

  it("returns undefined without an etag, never deriving it from revision", async () => {
    const { c, getIssue } = make();
    getIssue.mockResolvedValue({ result: dto() });
    await c.load();
    expect(c.ifMatch()).toBeUndefined();
    expect(c.getState().etag).toBeNull();
  });

  it("keeps the state of the newer reload when replies arrive in reverse order", async () => {
    const { c, getIssue } = make();
    const a = deferred();
    const b = deferred();
    getIssue.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const p1 = c.reload();
    const p2 = c.reload();
    b.resolve({ result: dto({ title: "new" }), etag: '"2"' });
    await p2;
    a.resolve({ result: dto({ title: "old" }), etag: '"1"' });
    await p1;
    expect(c.getState().issue?.title).toBe("new");
    expect(c.ifMatch()).toEqual({ "If-Match": '"2"' });
  });

  it("ignores a reply after dispose", async () => {
    const { c, getIssue } = make();
    const a = deferred();
    getIssue.mockReturnValue(a.promise);
    const listener = vi.fn();
    c.subscribe(listener);
    const p = c.load();
    listener.mockClear();
    const before = c.getState();
    c.dispose();
    a.resolve({ result: dto(), etag: '"1"' });
    await p;
    expect(listener).not.toHaveBeenCalled();
    expect(c.getState()).toBe(before);
  });

  it("treats a mismatched projectId or id as INVALID_RESPONSE and stores no etag", async () => {
    for (const over of [{ projectId: "other" }, { id: "other" }]) {
      const { c, getIssue } = make();
      getIssue.mockResolvedValue({ result: dto(over), etag: '"1"' });
      await c.load();
      expect(c.getState()).toMatchObject({ status: "error", error: "INVALID_RESPONSE", issue: null, etag: null });
      expect(c.ifMatch()).toBeUndefined();
    }
  });

  it("surfaces the server error code and drops a stale etag, with no retry", async () => {
    const { c, getIssue } = make();
    getIssue.mockResolvedValueOnce({ result: dto(), etag: '"1"' });
    await c.load();
    getIssue.mockResolvedValueOnce({ error: { code: "NOT_FOUND" } });
    await c.reload();
    expect(c.getState()).toMatchObject({ status: "error", error: "NOT_FOUND" });
    expect(c.ifMatch()).toBeUndefined();
    expect(getIssue).toHaveBeenCalledTimes(2);
  });
});

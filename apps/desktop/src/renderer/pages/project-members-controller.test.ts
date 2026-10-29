import { describe, expect, it, vi } from "vitest";
import { ProjectMembersController, type ProjectMembersApi } from "./project-members-controller.js";
import { projectDetailMessages as msg } from "./project-detail-messages.js";

const P = "11111111-1111-4111-8111-111111111111";
const SELF = "22222222-2222-4222-8222-222222222222";
const U2 = "33333333-3333-4333-8333-333333333333";
const U3 = "44444444-4444-4444-8444-444444444444";
const NEW = "55555555-5555-4555-8555-555555555555";
const member = (userId: string, roles: string[] = ["ENGINEER"], active = true) => ({ userId, roles, active, revision: 1 });
const page = (items: unknown[], nextCursor: string | null = null, etag = 'W/"m1"') => ({
  ok: true, statusCode: 200, result: { items, nextCursor, snapshotToken: "t" }, etag,
});
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
});
const okManage = { ok: true, statusCode: 200, result: { revision: 2, members: [] }, etag: 'W/"m9"' };
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

async function setup(over: { list?: unknown[]; manage?: unknown; canSubmit?: () => boolean } = {}) {
  const list = vi.fn();
  for (const r of over.list ?? [page([member(SELF, ["PROJECT_MANAGER"]), member(U2), member(U3, ["VIEWER"], false)])]) list.mockResolvedValueOnce(r);
  list.mockResolvedValue(page([member(SELF, ["PROJECT_MANAGER"]), member(U2)], null, 'W/"mx"'));
  const api = { shared: { listMembers: list, manageMembers: vi.fn().mockResolvedValue(over.manage ?? okManage) } };
  const onProjectArchived = vi.fn();
  let n = 0;
  const c = new ProjectMembersController(api as unknown as ProjectMembersApi, P, {
    selfUserId: SELF,
    newIntentId: () => `intent-${++n}`,
    onProjectArchived,
    ...(over.canSubmit ? { canSubmit: over.canSubmit } : {}),
  });
  await c.reload();
  return { api, c, onProjectArchived };
}

describe("ProjectMembersController", () => {
  it("loads with limit 50, builds row view models", async () => {
    const { api, c } = await setup({ list: [page([member(SELF, ["PROJECT_MANAGER", "REVIEWER"]), member(U2, ["X"]), member(U3, ["VIEWER"], false)])] });
    expect(api.shared.listMembers).toHaveBeenCalledWith({ path: { projectId: P }, query: { limit: 50 } });
    const [a, b, d] = c.getState().rows;
    expect(a).toMatchObject({ isSelf: true, roleLabels: ["quản lý dự án", "người duyệt"], statusLabel: msg.memberActive, actions: ["update", "remove"] });
    expect(b).toMatchObject({ isSelf: false, roleLabels: ["X"] });
    expect(d).toMatchObject({ active: false, statusLabel: msg.memberInactive, actions: [] });
    expect(c.getState().etag).toBe('W/"m1"');
  });

  it("loadMore passes the cursor, appends and keeps the newest etag", async () => {
    const { api, c } = await setup({ list: [page([member(SELF)], "c1", 'W/"a"'), page([member(U2)], null, 'W/"b"')] });
    await c.loadMore();
    expect(api.shared.listMembers.mock.calls[1]?.[0].query).toEqual({ limit: 50, cursor: "c1" });
    expect(c.getState().rows.map((r) => r.userId)).toEqual([SELF, U2]);
    expect(c.getState().etag).toBe('W/"b"');
  });

  it("discards a load-more reply that arrives after reload", async () => {
    const late = deferred();
    const { api, c } = await setup({ list: [page([member(SELF)], "c1", 'W/"a"')] });
    api.shared.listMembers.mockReturnValueOnce(late.promise);
    const more = c.loadMore();
    await c.reload();
    late.resolve(page([member(U2)], null, 'W/"old"'));
    await more;
    expect(c.getState().etag).toBe('W/"mx"');
    expect(c.getState().rows.map((r) => r.userId)).toEqual([SELF, U2]);
  });

  it("ADD sends one change with If-Match and intent, then reloads and announces", async () => {
    const { api, c } = await setup();
    c.openAdd();
    c.setUserId(` ${NEW} `);
    c.toggleRole("REVIEWER", true);
    c.setReason(" thêm ");
    await c.submit();
    expect(api.shared.manageMembers).toHaveBeenCalledWith(
      { path: { projectId: P }, header: { "If-Match": 'W/"m1"' }, body: { changes: [{ action: "ADD", userId: NEW, roles: ["REVIEWER"], reason: "thêm" }] } },
      { intentId: "intent-1" },
    );
    expect(api.shared.listMembers).toHaveBeenCalledTimes(2);
    expect(c.getState()).toMatchObject({ message: msg.memberAdded, form: null, etag: 'W/"mx"' });
  });

  it("UPDATE and REMOVE (handover only when chosen)", async () => {
    const { api, c } = await setup();
    c.openUpdate(U2);
    c.toggleRole("VIEWER", true);
    c.setReason("r");
    await c.submit();
    expect(api.shared.manageMembers.mock.calls[0]?.[0].body.changes).toEqual([{ action: "UPDATE", userId: U2, roles: ["ENGINEER", "VIEWER"], reason: "r" }]);
    c.openRemove(U2);
    expect(c.getState().handoverCandidates).toEqual([SELF]);
    c.setReason("r");
    await c.submit();
    expect(api.shared.manageMembers.mock.calls[1]?.[0].body.changes).toEqual([{ action: "REMOVE", userId: U2, reason: "r" }]);
    c.openRemove(U2);
    c.setReason("r");
    c.setHandoverUserId(SELF);
    await c.submit();
    expect(api.shared.manageMembers.mock.calls[2]?.[0].body.changes[0]).toMatchObject({ handoverUserId: SELF });
  });

  it("offers no actions for inactive members", async () => {
    const { c } = await setup();
    c.openRemove(U3);
    c.openUpdate(U3);
    expect(c.getState().form).toBeNull();
  });

  it("blocks invalid input", async () => {
    const { api, c } = await setup();
    c.openAdd();
    c.setUserId("nope");
    c.toggleRole("VIEWER", true);
    c.setReason("r");
    expect(c.getState().canSubmit).toBe(false);
    expect(c.getState().fieldErrors.userId).toBe(msg.memberUserIdInvalid);
    c.setUserId(NEW);
    expect(c.getState().canSubmit).toBe(true);
    c.toggleRole("VIEWER", false);
    expect(c.getState().canSubmit).toBe(false);
    c.toggleRole("VIEWER", true);
    c.setReason("   ");
    expect(c.getState().canSubmit).toBe(false);
    c.setReason("x".repeat(2001));
    expect(c.getState().canSubmit).toBe(false);
    await c.submit();
    expect(api.shared.manageMembers).not.toHaveBeenCalled();
    c.setReason("x".repeat(2000));
    expect(c.getState().canSubmit).toBe(true);
  });

  it("offline blocks submit", async () => {
    let online = false;
    const { api, c } = await setup({ canSubmit: () => online });
    c.openAdd();
    c.setUserId(NEW);
    c.toggleRole("VIEWER", true);
    c.setReason("r");
    await c.submit();
    expect(api.shared.manageMembers).not.toHaveBeenCalled();
    online = true;
    expect(c.getState().canSubmit).toBe(true);
  });

  it.each([
    [409, "PRECONDITION_FAILED_STALE"],
    [428, "PRECONDITION_REQUIRED"],
  ])("stale %s reloads, keeps the form, renews the intent for the new etag", async (status, code) => {
    const { api, c } = await setup({ manage: fail(status, code) });
    c.openAdd();
    c.setUserId(NEW);
    c.toggleRole("VIEWER", true);
    c.setReason("r");
    await c.submit();
    expect(c.getState()).toMatchObject({ message: msg.membersStale, etag: 'W/"mx"' });
    expect(c.getState().form).toMatchObject({ userId: NEW, reason: "r" });
    api.shared.manageMembers.mockResolvedValue(okManage);
    await c.submit();
    expect(api.shared.manageMembers.mock.calls[1]?.[0].header["If-Match"]).toBe('W/"mx"');
    expect(api.shared.manageMembers.mock.calls[1]?.[1]).toEqual({ intentId: "intent-2" });
  });

  it("reuses the intent for an unchanged body and etag after a 5xx", async () => {
    const { api, c } = await setup({ manage: fail(503, "UNAVAILABLE") });
    c.openAdd();
    c.setUserId(NEW);
    c.toggleRole("VIEWER", true);
    c.setReason("r");
    await c.submit();
    await c.submit();
    expect(api.shared.manageMembers.mock.calls[1]?.[1]).toEqual({ intentId: "intent-1" });
  });

  it("shows a load-more failure, keeps rows, blocks submit and recovers on retry", async () => {
    const { api, c } = await setup({ list: [page([member(SELF)], "c1", 'W/"a"')] });
    api.shared.listMembers.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    c.openAdd();
    await c.loadMore();
    expect(c.getState()).toMatchObject({ status: "ready", message: msg.membersLoadMoreFailed, retryable: true, canSubmit: false });
    expect(c.getState().rows).toHaveLength(1);
    api.shared.listMembers.mockResolvedValueOnce(page([member(U2)], null, 'W/"b"'));
    await c.loadMore();
    expect(c.getState()).toMatchObject({ message: null, retryable: false });
    expect(c.getState().rows).toHaveLength(2);
  });

  it("renews the intent when the change differs", async () => {
    const { api, c } = await setup({ manage: fail(409, "PRECONDITION_FAILED_STALE") });
    c.openAdd();
    c.setUserId(NEW);
    c.toggleRole("VIEWER", true);
    c.setReason("r");
    await c.submit();
    c.setReason("r2");
    await c.submit();
    expect(api.shared.manageMembers.mock.calls[1]?.[1]).toEqual({ intentId: "intent-2" });
  });

  it("blocks a valid submission until a failed page finishes retrying", async () => {
    const { api, c } = await setup({ list: [page([member(SELF)], "c1")] });
    c.openAdd();
    c.setUserId(NEW);
    c.toggleRole("VIEWER", true);
    c.setReason("r");
    api.shared.listMembers.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    await c.loadMore();
    expect(c.getState().canSubmit).toBe(false);
    const retry = deferred();
    api.shared.listMembers.mockReturnValueOnce(retry.promise);
    const loading = c.loadMore();
    expect(c.getState()).toMatchObject({ loadingMore: true, canSubmit: false });
    await c.submit();
    expect(api.shared.manageMembers).not.toHaveBeenCalled();
    retry.resolve(page([member(U2)], null, 'W/"m2"'));
    await loading;
    expect(c.getState()).toMatchObject({ canSubmit: true, retryable: false, message: null });
  });

  it("exposes a failed page even when a mutation outcome is still displayed", async () => {
    const { api, c } = await setup();
    c.openRemove(U2);
    c.setReason("r");
    api.shared.listMembers.mockResolvedValueOnce(page([member(SELF)], "c1", 'W/"m2"'));
    await c.submit();
    expect(c.getState().message).toBe(msg.memberRemoved);
    api.shared.listMembers.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    await c.loadMore();
    expect(c.getState()).toMatchObject({ message: msg.membersLoadMoreFailed, retryable: true });
    expect(c.getState().rows).toHaveLength(1);
  });

  it("exposes a failed stale reload and allows recovery without losing the form", async () => {
    const { api, c } = await setup({ manage: fail(409, "PRECONDITION_FAILED_STALE") });
    c.openRemove(U2);
    c.setReason("r");
    api.shared.listMembers.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    await c.submit();
    expect(c.getState()).toMatchObject({ status: "error", message: msg.membersLoadFailed, retryable: true, canSubmit: false });
    await c.reload();
    expect(c.getState()).toMatchObject({ status: "ready", retryable: false, canSubmit: true, form: { userId: U2, reason: "r" } });
  });

  const removeWith = async (manage: unknown) => {
    const s = await setup({ manage });
    s.c.openRemove(U2);
    s.c.setReason("r");
    await s.c.submit();
    return s;
  };

  it("maps open work using details counts, generic otherwise, never server text", async () => {
    const a = await removeWith(fail(409, "MEMBER_HAS_OPEN_WORK", { details: { userId: U2, openIssueCount: 3, pendingApprovalCount: 0 } }));
    expect(a.c.getState().message).toBe("thành viên còn 3 issue mở và 0 phê duyệt chờ");
    const b = await removeWith(fail(409, "MEMBER_HAS_OPEN_WORK", { details: { openIssueCount: -1, pendingApprovalCount: 2 } }));
    expect(b.c.getState().message).toBe(msg.membersOpenWorkGeneric);
    const c = await removeWith(fail(409, "MEMBER_HAS_OPEN_WORK"));
    expect(c.c.getState().message).toBe(msg.membersOpenWorkGeneric);
  });

  it("maps remaining errors", async () => {
    expect((await removeWith(fail(409, "LAST_PROJECT_MANAGER"))).c.getState().message).toBe(msg.membersLastManager);
    expect((await removeWith(fail(403, "FORBIDDEN"))).c.getState().message).toBe(msg.forbidden);
    expect((await removeWith(fail(500, "INTERNAL"))).c.getState()).toMatchObject({ message: msg.retryable, retryable: true });
    expect((await removeWith(fail(0, "OFFLINE", { retryable: true }))).c.getState().message).toBe(msg.retryable);
    const nf = await removeWith(fail(422, "MEMBER_NOT_FOUND"));
    expect(nf.c.getState().message).toBe(msg.memberNotFound);
    expect(nf.api.shared.listMembers).toHaveBeenCalledTimes(2);
    const ar = await removeWith(fail(409, "PROJECT_ARCHIVED"));
    expect(ar.c.getState().message).toBe(msg.archived);
    expect(ar.onProjectArchived).toHaveBeenCalledTimes(1);
  });

  it("maps already-active and validation pointers to fields", async () => {
    const s = await setup({ manage: fail(422, "MEMBER_ALREADY_ACTIVE") });
    s.c.openAdd();
    s.c.setUserId(NEW);
    s.c.toggleRole("VIEWER", true);
    s.c.setReason("r");
    await s.c.submit();
    expect(s.c.getState().fieldErrors.userId).toBe(msg.memberAlreadyActive);
    const v = await setup({ manage: fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/body/changes/0/reason" }, { path: "/body/changes/0/handoverUserId" }] }) });
    v.c.openRemove(U2);
    v.c.setReason("r");
    await v.c.submit();
    expect(Object.keys(v.c.getState().fieldErrors).sort()).toEqual(["handoverUserId", "reason"]);
  });

  it("drops late replies after dispose", async () => {
    const d = deferred();
    const { api, c } = await setup();
    api.shared.manageMembers.mockReturnValue(d.promise);
    c.openRemove(U2);
    c.setReason("r");
    const p = c.submit();
    c.dispose();
    d.resolve(okManage);
    await p;
    expect(api.shared.listMembers).toHaveBeenCalledTimes(1);
  });
});

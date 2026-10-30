// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeApi } from "@mach-bim/desktop-preload";
import { ProjectDetailPanel } from "./project-detail.js";
import { projectDetailMessages as m } from "./project-detail-messages.js";
import type { ProjectDto } from "./project-detail-controller.js";
import type { OfflineDecision } from "../network-status.js";

const P = "11111111-1111-4111-8111-111111111111";
const SELF = "22222222-2222-4222-8222-222222222222";
const U2 = "33333333-3333-4333-8333-333333333333";
const U3 = "44444444-4444-4444-8444-444444444444";
const U4 = "66666666-6666-4666-8666-666666666666";
const NEW = "55555555-5555-4555-8555-555555555555";
const project = (over: Partial<ProjectDto> = {}): ProjectDto => ({
  id: P, code: "P-001", name: "Tòa nhà A", ownerId: "u1", mode: "DESIGN", phase: "Concept",
  timezone: "Asia/Ho_Chi_Minh", startDate: "2026-01-01", endDate: "2026-12-31", archived: false, revision: 1,
  settingsScopeId: "s1", ...over,
});
const member = (userId: string, roles: string[] = ["ENGINEER"], active = true) => ({ userId, roles, active, revision: 1 });
const page = (items: unknown[], nextCursor: string | null = null, etag = 'W/"m1"') => ({
  ok: true, statusCode: 200, result: { items, nextCursor, snapshotToken: "t" }, etag,
});
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
});
const okManage = { ok: true, statusCode: 200, result: { revision: 2, members: [] }, etag: 'W/"m9"' };
const first = () => page([member(SELF, ["PROJECT_MANAGER"]), member(U2), member(U3, ["VIEWER"], false), member(U4, ["REVIEWER"])]);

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

function makeApi(over: { list?: unknown[]; manage?: unknown; project?: ProjectDto } = {}) {
  const base = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: P });
  const list = vi.fn();
  for (const r of over.list ?? [first()]) list.mockResolvedValueOnce(r);
  list.mockResolvedValue(first());
  return {
    ...base,
    shared: {
      ...base.shared,
      getProject: vi.fn().mockResolvedValue({ ok: true, statusCode: 200, result: over.project ?? project(), etag: 'W/"e1"' }),
      listMembers: list,
      manageMembers: vi.fn().mockResolvedValue(over.manage ?? okManage),
    },
  };
}
type Api = ReturnType<typeof makeApi>;
async function render(api: Api, extra: { offlineDecision?: OfflineDecision; projectId?: string } = {}) {
  const cb = { onClose: vi.fn(), onProjectArchived: vi.fn() };
  await act(async () => root.render(
    <ProjectDetailPanel key={extra.projectId ?? P} api={api} projectId={extra.projectId ?? P} selfUserId={SELF} offlineDecision={extra.offlineDecision} {...cb} />,
  ));
  return cb;
}
const buttons = (label: string) => [...container.querySelectorAll("button")].filter((b) => b.textContent === label);
const button = (label: string) => buttons(label)[0]!;
const membersSection = () => container.querySelector(`section[aria-labelledby] section`)!;
const rows = () => [...membersSection().querySelectorAll("tbody tr")];
const status = () => membersSection().querySelector('[role="status"]')!.textContent;
const field = (label: string) =>
  [...membersSection().querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")!;
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = (el: HTMLElement) => act(async () => el.click());
const offline: OfflineDecision = () => ({ allowed: false }) as ReturnType<OfflineDecision>;

describe("project members section", () => {
  it("renders the members table with self marker, roles and states", async () => {
    const api = await (async () => { const a = makeApi(); await render(a); return a; })();
    expect(api.shared.listMembers).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(4);
    expect(rows()[0]!.textContent).toContain(`${SELF} ${m.memberSelf}`);
    expect(rows()[0]!.textContent).toContain("quản lý dự án");
    expect(rows()[1]!.textContent).not.toContain(m.memberSelf);
    expect(rows()[2]!.textContent).toContain(m.memberInactive);
    expect(rows()[2]!.querySelectorAll("button")).toHaveLength(0);
    expect(rows()[1]!.querySelectorAll("button")).toHaveLength(2);
  });

  it("appends the next page with tải thêm", async () => {
    await render(makeApi({ list: [page([member(SELF)], "c1"), page([member(U2)])] }));
    expect(rows()).toHaveLength(1);
    await click(button(m.memberLoadMore));
    expect(rows()).toHaveLength(2);
    expect(buttons(m.memberLoadMore)).toHaveLength(0);
  });

  it("adds a member once and announces after the reload", async () => {
    const api = makeApi();
    await render(api);
    await click(button(m.memberAdd));
    await type(field(m.memberFieldUserId) as HTMLInputElement, NEW);
    await click(field(m.memberRoles.VIEWER));
    await type(field(m.memberFieldReason) as HTMLTextAreaElement, "cần xem");
    await act(async () => button(m.memberSubmit).click());
    expect(api.shared.manageMembers).toHaveBeenCalledTimes(1);
    expect(api.shared.manageMembers.mock.calls[0]?.[0].body).toEqual({
      changes: [{ action: "ADD", userId: NEW, roles: ["VIEWER"], reason: "cần xem" }],
    });
    expect(api.shared.listMembers).toHaveBeenCalledTimes(2);
    expect(container.querySelector("form[aria-label='" + m.memberAdd + "']")).toBeNull();
    expect(status()).toBe(m.memberAdded);
  });

  it("changes roles with prefilled checkboxes", async () => {
    const api = makeApi();
    await render(api);
    await click(buttons(m.memberChangeRoles)[1]!);
    expect((field(m.memberRoles.ENGINEER) as HTMLInputElement).checked).toBe(true);
    expect((field(m.memberRoles.VIEWER) as HTMLInputElement).checked).toBe(false);
    await click(field(m.memberRoles.VIEWER));
    await type(field(m.memberFieldReason) as HTMLTextAreaElement, "đổi");
    await act(async () => button(m.memberSubmit).click());
    expect(api.shared.manageMembers.mock.calls[0]?.[0].body.changes[0]).toMatchObject({ action: "UPDATE", userId: U2, roles: ["ENGINEER", "VIEWER"] });
    expect(status()).toBe(m.memberUpdated);
  });

  it("removes with a handover list of other active members only", async () => {
    const api = makeApi();
    await render(api);
    await click(buttons(m.memberRemove)[1]!);
    const select = field(m.memberFieldHandover) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(["", SELF, U4]);
    await act(async () => {
      select.value = U4;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await type(field(m.memberFieldReason) as HTMLTextAreaElement, "nghỉ");
    await act(async () => button(m.memberSubmit).click());
    expect(api.shared.manageMembers).toHaveBeenCalledTimes(1);
    expect(api.shared.manageMembers.mock.calls[0]?.[0].body.changes[0]).toEqual({ action: "REMOVE", userId: U2, handoverUserId: U4, reason: "nghỉ" });
    expect(status()).toBe(m.memberRemoved);
  });

  it("keeps a single form open: opening another discards the previous", async () => {
    const api = makeApi();
    await render(api);
    await click(button(m.memberAdd));
    await click(buttons(m.memberRemove)[1]!);
    expect(membersSection().querySelectorAll("form")).toHaveLength(1);
    expect(membersSection().querySelector("form")!.getAttribute("aria-label")).toBe(m.memberRemove);
    expect(api.shared.manageMembers).not.toHaveBeenCalled();
  });

  it("shows open-work counts", async () => {
    const api = makeApi({ manage: fail(409, "MEMBER_HAS_OPEN_WORK", { details: { openIssueCount: 3, pendingApprovalCount: 2 } }) });
    await render(api);
    await click(buttons(m.memberRemove)[1]!);
    await type(field(m.memberFieldReason) as HTMLTextAreaElement, "x");
    await act(async () => button(m.memberSubmit).click());
    expect(status()).toBe(m.membersOpenWork(3, 2));
  });

  it("links MEMBER_ALREADY_ACTIVE to the user id field", async () => {
    const api = makeApi({ manage: fail(422, "MEMBER_ALREADY_ACTIVE") });
    await render(api);
    await click(button(m.memberAdd));
    await type(field(m.memberFieldUserId) as HTMLInputElement, NEW);
    await click(field(m.memberRoles.VIEWER));
    await type(field(m.memberFieldReason) as HTMLTextAreaElement, "x");
    await act(async () => button(m.memberSubmit).click());
    const el = field(m.memberFieldUserId);
    const err = document.getElementById(el.getAttribute("aria-describedby")!)!;
    expect(err.textContent).toBe(m.memberAlreadyActive);
  });

  it("keeps typed input on a stale 409", async () => {
    const api = makeApi({ manage: fail(409, "PRECONDITION_FAILED_STALE") });
    await render(api);
    await click(button(m.memberAdd));
    await type(field(m.memberFieldUserId) as HTMLInputElement, NEW);
    await click(field(m.memberRoles.VIEWER));
    await type(field(m.memberFieldReason) as HTMLTextAreaElement, "lý do");
    await act(async () => button(m.memberSubmit).click());
    expect(status()).toBe(m.membersStale);
    expect(field(m.memberFieldUserId).value).toBe(NEW);
    expect(field(m.memberFieldReason).value).toBe("lý do");
  });

  it("disables every member control when offline", async () => {
    await render(makeApi(), { offlineDecision: offline });
    expect(button(m.memberAdd).disabled).toBe(true);
    for (const b of [...buttons(m.memberChangeRoles), ...buttons(m.memberRemove)]) expect(b.disabled).toBe(true);
  });

  it("disables every member control when the project is archived", async () => {
    await render(makeApi({ project: project({ archived: true }) }));
    expect(button(m.memberAdd).disabled).toBe(true);
    for (const b of [...buttons(m.memberChangeRoles), ...buttons(m.memberRemove)]) expect(b.disabled).toBe(true);
  });

  it("disables the open form and paging when going offline, preserving the draft", async () => {
    const api = makeApi({ list: [page([member(SELF), member(U2)], "c1")] });
    await render(api);
    await click(button(m.memberRemove));
    await type(field(m.memberFieldReason) as HTMLTextAreaElement, "giữ bản nháp");
    await render(api, { offlineDecision: offline });
    for (const control of membersSection().querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>("input, textarea, select, button")) {
      expect(control.disabled).toBe(true);
    }
    await render(api);
    expect(field(m.memberFieldReason).value).toBe("giữ bản nháp");
    expect(api.shared.listMembers).toHaveBeenCalledTimes(1);
    expect(api.shared.manageMembers).not.toHaveBeenCalled();
  });

  it("reloads the panel after PROJECT_ARCHIVED and disables the open member form", async () => {
    const api = makeApi({ manage: fail(409, "PROJECT_ARCHIVED") });
    await render(api);
    api.shared.getProject.mockResolvedValue({ ok: true, statusCode: 200, result: project({ archived: true }), etag: 'W/"e2"' });
    await click(button(m.memberRemove));
    await type(field(m.memberFieldReason) as HTMLTextAreaElement, "x");
    await click(button(m.memberSubmit));
    expect(api.shared.getProject).toHaveBeenCalledTimes(2);
    expect(api.shared.manageMembers).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(m.archivedBadge);
    expect(status()).toBe(m.archived);
    for (const control of membersSection().querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>("input, textarea, select, button")) {
      expect(control.disabled).toBe(true);
    }
  });

  it("drops late replies after switching to another project", async () => {
    const api = makeApi();
    let resolve!: (v: unknown) => void;
    api.shared.listMembers.mockReset();
    api.shared.listMembers.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    api.shared.listMembers.mockResolvedValue(page([member(U3)]));
    await render(api);
    const nextId = "99999999-9999-4999-8999-999999999999";
    api.shared.getProject.mockResolvedValue({ ok: true, statusCode: 200, result: project({ id: nextId }), etag: 'W/"e2"' });
    await render(api, { projectId: nextId });
    expect(api.shared.listMembers).toHaveBeenCalledTimes(2);
    expect(api.shared.listMembers.mock.calls[1]?.[0].path.projectId).toBe(nextId);
    await act(async () => resolve(first()));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.textContent).toContain(U3);
    expect(container.textContent).not.toContain(SELF);
  });

  it("disposes the members controller before a late mutation reply", async () => {
    const api = makeApi();
    let resolve!: (v: unknown) => void;
    api.shared.manageMembers.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    await render(api);
    await click(button(m.memberRemove));
    await type(field(m.memberFieldReason) as HTMLTextAreaElement, "x");
    await click(button(m.memberSubmit));
    expect(api.shared.manageMembers).toHaveBeenCalledTimes(1);
    const nextId = "99999999-9999-4999-8999-999999999999";
    api.shared.getProject.mockResolvedValue({ ok: true, statusCode: 200, result: project({ id: nextId }), etag: 'W/"e2"' });
    api.shared.listMembers.mockResolvedValue(page([member(U3)]));
    await render(api, { projectId: nextId });
    await act(async () => resolve(okManage));
    expect(api.shared.listMembers).toHaveBeenCalledTimes(2);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.textContent).toContain(U3);
    expect(status()).toBe("");
  });
});

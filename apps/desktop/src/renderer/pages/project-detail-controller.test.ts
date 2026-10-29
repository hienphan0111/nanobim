import { describe, expect, it, vi } from "vitest";
import { ProjectDetailController, type ProjectDetailApi, type ProjectDto } from "./project-detail-controller.js";
import { projectDetailMessages as msg } from "./project-detail-messages.js";

const P = "11111111-1111-4111-8111-111111111111";
const project = (over: Partial<ProjectDto> = {}): ProjectDto => ({
  id: P, code: "P-001", name: "Tòa nhà A", ownerId: "u1", mode: "DESIGN", phase: "Concept",
  timezone: "Asia/Ho_Chi_Minh", startDate: "2026-01-01", endDate: "2026-12-31", archived: false, revision: 1,
  settingsScopeId: "s1", ...over,
});
const okGet = (result = project(), etag = 'W/"e1"') => ({ ok: true, statusCode: 200, result, etag });
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
});
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

async function setup(over: { get?: unknown; update?: unknown; archive?: unknown; canSubmit?: () => boolean } = {}) {
  const api = {
    shared: {
      getProject: vi.fn().mockResolvedValue(over.get ?? okGet()),
      updateProject: vi.fn().mockResolvedValue(over.update ?? { ok: true, statusCode: 200, result: project({ name: "Mới", revision: 2 }), etag: 'W/"e2"' }),
      archiveProject: vi.fn().mockResolvedValue(over.archive ?? { ok: true, statusCode: 200, result: project({ archived: true }), etag: 'W/"e3"' }),
    },
  };
  const cb = { onProjectUpdated: vi.fn(), onProjectArchived: vi.fn(), onNotFound: vi.fn() };
  let n = 0;
  const c = new ProjectDetailController(api as unknown as ProjectDetailApi, P, {
    newIntentId: () => `intent-${++n}`,
    ...(over.canSubmit ? { canSubmit: over.canSubmit } : {}),
    ...cb,
  });
  await c.load();
  return { api, c, cb };
}

describe("ProjectDetailController", () => {
  it("load stores project and etag; draft is prefilled", async () => {
    const { api, c } = await setup();
    expect(api.shared.getProject).toHaveBeenCalledWith({ path: { projectId: P } });
    expect(c.getState()).toMatchObject({ status: "ready", etag: 'W/"e1"', archived: false, canSave: false });
    expect(c.getState().draft.name).toBe("Tòa nhà A");
  });

  it("an archived project loads read-only", async () => {
    const { c, api } = await setup({ get: okGet(project({ archived: true })) });
    c.setField("name", "x");
    c.setReason("lý do");
    expect(c.getState()).toMatchObject({ archived: true, canSave: false, canArchive: false });
    await c.save();
    await c.archive();
    expect(api.shared.updateProject).not.toHaveBeenCalled();
    expect(api.shared.archiveProject).not.toHaveBeenCalled();
  });

  it("does not normalize untouched metadata into a pending change", async () => {
    const { api, c } = await setup({ get: okGet(project({ phase: " Concept " })) });
    expect(c.getState()).toMatchObject({ changedFields: [], canSave: false });
    await c.save();
    expect(api.shared.updateProject).not.toHaveBeenCalled();
    c.setField("name", "Mới");
    await c.save();
    expect(api.shared.updateProject.mock.calls[0]?.[0].body).toEqual({ name: "Mới" });
  });

  it("sends only the changed field with If-Match and the intent", async () => {
    const { api, c } = await setup();
    await c.save();
    expect(api.shared.updateProject).not.toHaveBeenCalled();
    c.setField("name", " Mới ");
    expect(c.getState().changedFields).toEqual(["name"]);
    await c.save();
    expect(api.shared.updateProject).toHaveBeenCalledWith(
      { path: { projectId: P }, header: { "If-Match": 'W/"e1"' }, body: { name: "Mới" } },
      { intentId: "intent-1" },
    );
  });

  it("reuses the intent on retry after 5xx and renews it when the body changes", async () => {
    const { api, c } = await setup();
    api.shared.updateProject.mockResolvedValueOnce(fail(503, "UNAVAILABLE")).mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    c.setField("name", "B");
    await c.save();
    expect(c.getState()).toMatchObject({ message: msg.retryable, retryable: true });
    expect(c.getState().draft.name).toBe("B");
    await c.save();
    c.setField("name", "C");
    await c.save();
    const ids = api.shared.updateProject.mock.calls.map((x) => x[1].intentId);
    expect(ids).toEqual(["intent-1", "intent-1", "intent-2"]);
  });

  it("after 200 uses the new etag, resets the draft and fires onProjectUpdated once", async () => {
    const { api, c, cb } = await setup();
    c.setField("name", "Mới");
    await c.save();
    expect(cb.onProjectUpdated).toHaveBeenCalledTimes(1);
    expect(cb.onProjectUpdated).toHaveBeenCalledWith(expect.objectContaining({ name: "Mới" }));
    expect(c.getState()).toMatchObject({ etag: 'W/"e2"', changedFields: [], canSave: false });
    c.setField("code", "P-002");
    await c.save();
    expect(api.shared.updateProject.mock.calls[1]?.[0].header).toEqual({ "If-Match": 'W/"e2"' });
  });

  it.each([[409, "PRECONDITION_FAILED_STALE"], [428, "PRECONDITION_REQUIRED"]])("%s reloads once and keeps the draft", async (status, code) => {
    const { api, c } = await setup();
    api.shared.updateProject.mockResolvedValueOnce(fail(status, code));
    api.shared.getProject.mockResolvedValueOnce(okGet(project({ code: "SRV", revision: 5 }), 'W/"e9"'));
    c.setField("name", "Mới");
    await c.save();
    expect(api.shared.getProject).toHaveBeenCalledTimes(2);
    expect(c.getState()).toMatchObject({ message: msg.stale, etag: 'W/"e9"', saving: false });
    expect(c.getState().draft).toMatchObject({ name: "Mới", code: "SRV" });
    await c.save();
    expect(api.shared.updateProject.mock.calls[1]?.[0].header).toEqual({ "If-Match": 'W/"e9"' });
  });

  it("a reload drops edits that now equal the server", async () => {
    const { api, c } = await setup();
    api.shared.updateProject.mockResolvedValueOnce(fail(409, "PRECONDITION_FAILED_STALE"));
    api.shared.getProject.mockResolvedValueOnce(okGet(project({ name: "Mới" }), 'W/"e9"'));
    c.setField("name", "Mới");
    c.setField("code", "P-9");
    await c.save();
    expect(c.getState().changedFields).toEqual(["code"]);
  });

  it("a stale reload takes server values for edits reverted before saving", async () => {
    const { api, c } = await setup();
    c.setField("code", "temporary");
    c.setField("code", " P-001 ");
    c.setField("name", "Mới");
    api.shared.updateProject.mockResolvedValueOnce(fail(409, "PRECONDITION_FAILED_STALE"));
    api.shared.getProject.mockResolvedValueOnce(okGet(project({ code: "SRV" }), 'W/"e9"'));
    await c.save();
    expect(c.getState().draft).toMatchObject({ code: "SRV", name: "Mới" });
    expect(c.getState().changedFields).toEqual(["name"]);
    await c.save();
    expect(api.shared.updateProject.mock.calls[1]?.[0].body).toEqual({ name: "Mới" });
  });

  it("maps the error table without surfacing server text", async () => {
    const cases: [unknown, (s: ReturnType<ProjectDetailController["getState"]>) => void][] = [
      [fail(409, "PROJECT_CODE_CONFLICT"), (s) => expect(s.fieldErrors.code).toBe(msg.codeConflict)],
      [fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/body/endDate", code: "x" }] }), (s) => expect(s.fieldErrors.endDate).toBe(msg.invalidField)],
      [fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/weird" }] }), (s) => expect(s.message).toBe(msg.validationFailed)],
      [fail(403, "FORBIDDEN"), (s) => expect(s.message).toBe(msg.forbidden)],
      [fail(409, "PROJECT_ARCHIVED"), (s) => expect(s.message).toBe(msg.archived)],
    ];
    for (const [frame, check] of cases) {
      const { c, api } = await setup({ update: frame });
      c.setField("name", "Mới");
      await c.save();
      const s = c.getState();
      check(s);
      expect(JSON.stringify(s)).not.toContain("raw ");
      if (JSON.stringify(frame).includes("PROJECT_ARCHIVED")) expect(api.shared.getProject).toHaveBeenCalledTimes(2);
    }
  });

  it("404 fires onNotFound", async () => {
    const { c, cb } = await setup({ update: fail(404, "NOT_FOUND") });
    c.setField("name", "Mới");
    await c.save();
    expect(c.getState().message).toBe(msg.notFound);
    expect(cb.onNotFound).toHaveBeenCalledTimes(1);
  });

  it("client checks block save", async () => {
    const { api, c } = await setup();
    const bad: [string, string][] = [
      ["code", "  "], ["code", "x".repeat(41)], ["name", "x".repeat(201)], ["endDate", "2025-12-31"], ["timezone", "Not/AZone"],
      ["startDate", "2026-02-30"],
    ];
    for (const [f, v] of bad) {
      c.setField(f as "code", v);
      expect(c.getState().canSave, `${f}=${v}`).toBe(false);
      await c.save();
      c.setField(f as "code", project()[f as "code"] ?? "");
    }
    expect(api.shared.updateProject).not.toHaveBeenCalled();
  });

  it("clearing phase sends an empty string; clearing a set date is an error and is not sent", async () => {
    const { api, c } = await setup();
    c.setField("endDate", "");
    expect(c.getState().fieldErrors.endDate).toBe(msg.cannotClearDate);
    expect(c.getState().canSave).toBe(false);
    c.setField("endDate", "2026-12-31");
    c.setField("phase", "");
    expect(c.getState().canSave).toBe(true);
    await c.save();
    expect(api.shared.updateProject.mock.calls[0]?.[0].body).toEqual({ phase: "" });
  });

  it("archive validates the reason, uses the etag and fires onProjectArchived", async () => {
    const { api, c, cb } = await setup();
    c.setReason("   ");
    expect(c.getState().canArchive).toBe(false);
    c.setReason("x".repeat(2001));
    expect(c.getState().canArchive).toBe(false);
    await c.archive();
    expect(api.shared.archiveProject).not.toHaveBeenCalled();
    c.setReason(" xong ");
    await c.archive();
    expect(api.shared.archiveProject).toHaveBeenCalledWith(
      { path: { projectId: P }, header: { "If-Match": 'W/"e1"' }, body: { reason: "xong" } },
      { intentId: "intent-1" },
    );
    expect(c.getState()).toMatchObject({ archived: true, canSave: false, canArchive: false });
    expect(cb.onProjectArchived).toHaveBeenCalledTimes(1);
  });

  it("maps archive validation to reason and unknown pointers to the form", async () => {
    const { api, c } = await setup();
    c.setReason("xong");
    api.shared.archiveProject.mockResolvedValueOnce(fail(422, "VALIDATION_FAILED", {
      fieldErrors: [{ path: "/body/reason", message: "raw reason" }, { path: "/body/unknown" }],
    }));
    await c.archive();
    expect(c.getState()).toMatchObject({ fieldErrors: { reason: msg.invalidField }, message: msg.validationFailed });
    expect(JSON.stringify(c.getState())).not.toContain("raw ");
    c.setReason("khác");
    expect(c.getState().fieldErrors).toEqual({});
  });

  it("archive retries keep the intent and stale reloads keep the reason", async () => {
    const { api, c } = await setup();
    c.setReason("xong");
    api.shared.archiveProject.mockResolvedValueOnce(fail(503, "UNAVAILABLE"))
      .mockResolvedValueOnce(fail(428, "PRECONDITION_REQUIRED"));
    await c.archive();
    await c.archive();
    expect(api.shared.archiveProject.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1"]);
    expect(c.getState()).toMatchObject({ reason: "xong", message: msg.stale, canArchive: true });
    expect(api.shared.getProject).toHaveBeenCalledTimes(2);
  });

  it.each(["update", "archive"] as const)("load supersedes an in-flight %s without applying its late reply", async (kind) => {
    const { api, c, cb } = await setup();
    const d = deferred();
    c.setField("name", "Mới");
    c.setReason("xong");
    const mutation = kind === "update" ? api.shared.updateProject : api.shared.archiveProject;
    mutation.mockReturnValueOnce(d.promise);
    const pending = kind === "update" ? c.save() : c.archive();
    api.shared.getProject.mockResolvedValueOnce(okGet(project({ code: "SRV" }), 'W/"e9"'));
    await c.load();
    expect(api.shared.getProject).toHaveBeenCalledTimes(2);
    expect(c.getState()).toMatchObject({ etag: 'W/"e9"', saving: false, draft: { code: "SRV", name: "Mới" } });
    const before = c.getState();
    d.resolve(okGet(project({ name: "Old reply", archived: kind === "archive" }), 'W/"e2"'));
    await pending;
    expect(c.getState()).toBe(before);
    expect(cb.onProjectUpdated).not.toHaveBeenCalled();
    expect(cb.onProjectArchived).not.toHaveBeenCalled();
  });

  it("a superseded mutation failure cannot reset the newer retry intent", async () => {
    const { api, c } = await setup();
    const d = deferred();
    api.shared.updateProject.mockReturnValueOnce(d.promise);
    c.setField("name", "B");
    const oldSave = c.save();
    await c.load();
    c.setField("name", "C");
    api.shared.updateProject.mockResolvedValue(fail(503, "UNAVAILABLE"));
    await c.save();
    d.resolve(fail(403, "FORBIDDEN"));
    await oldSave;
    await c.save();
    expect(api.shared.updateProject.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-2", "intent-2"]);
  });

  it("a newer load supersedes older reads, including their not-found callbacks", async () => {
    const { api, c, cb } = await setup();
    const d = deferred();
    api.shared.getProject.mockReturnValueOnce(d.promise);
    const oldLoad = c.load();
    api.shared.getProject.mockResolvedValueOnce(okGet(project({ code: "SRV" }), 'W/"e9"'));
    await c.load();
    const before = c.getState();
    d.resolve(fail(404, "NOT_FOUND"));
    await oldLoad;
    expect(c.getState()).toBe(before);
    expect(cb.onNotFound).not.toHaveBeenCalled();
  });

  it("drops replies after dispose", async () => {
    const { api, c, cb } = await setup();
    const d = deferred();
    api.shared.updateProject.mockReturnValueOnce(d.promise);
    c.setField("name", "Mới");
    const saving = c.save();
    const before = c.getState();
    c.dispose();
    d.resolve({ ok: true, statusCode: 200, result: project({ name: "Mới" }), etag: 'W/"e2"' });
    await saving;
    expect(c.getState()).toBe(before);
    expect(cb.onProjectUpdated).not.toHaveBeenCalled();
  });

  it("offline blocks save and archive with no call", async () => {
    let online = true;
    const { api, c } = await setup({ canSubmit: () => online });
    c.setField("name", "Mới");
    c.setReason("lý do");
    online = false;
    expect(c.getState()).toMatchObject({ canSave: false, canArchive: false });
    await c.save();
    await c.archive();
    expect(api.shared.updateProject).not.toHaveBeenCalled();
    expect(api.shared.archiveProject).not.toHaveBeenCalled();
  });

  it("ignores a second save while one is in flight", async () => {
    const { api, c } = await setup();
    const d = deferred();
    api.shared.updateProject.mockReturnValueOnce(d.promise);
    c.setField("name", "Mới");
    const first = c.save();
    await c.save();
    d.resolve(fail(503, "X"));
    await first;
    expect(api.shared.updateProject).toHaveBeenCalledTimes(1);
  });
});

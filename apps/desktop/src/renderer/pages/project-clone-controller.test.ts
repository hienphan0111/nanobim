import { describe, expect, it, vi } from "vitest";
import { ProjectCloneController, type ProjectCloneApi } from "./project-clone-controller.js";
import type { ProjectDto } from "./project-detail-controller.js";
import { projectDetailMessages as msg } from "./project-detail-messages.js";

const P = "11111111-1111-4111-8111-111111111111";
const created: ProjectDto = {
  id: "22222222-2222-4222-8222-222222222222", code: "N-1", name: "Bản sao", ownerId: "u1", mode: "DESIGN",
  timezone: "UTC", archived: false, revision: 1, settingsScopeId: "s",
};
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
});
const okClone = { ok: true, statusCode: 201, result: created, etag: 'W/"n1"' };

function setup(clone: unknown = okClone, extra: { canSubmit?: () => boolean } = {}) {
  const cloneProject = vi.fn().mockResolvedValue(clone);
  let etag: string | null = 'W/"e1"';
  const cb = { onStale: vi.fn(), onCloned: vi.fn(), onNotFound: vi.fn() };
  let n = 0;
  const c = new ProjectCloneController({ shared: { cloneProject } } as unknown as ProjectCloneApi, P, {
    newIntentId: () => `intent-${++n}`,
    getEtag: () => etag,
    ...extra,
    ...cb,
  });
  const fill = () => {
    c.setField("newCode", "  N-1 ");
    c.setField("newName", " Bản sao ");
  };
  return { c, cloneProject, cb, fill, setEtag: (e: string | null) => { etag = e; } };
}

describe("ProjectCloneController", () => {
  it("has the documented defaults", () => {
    const { c } = setup();
    expect(c.getState().draft).toEqual({ newCode: "", newName: "", copyConfig: true, copyTemplates: false });
    expect(c.getState().canSubmit).toBe(false);
  });

  it("submits all four fields trimmed with If-Match and an intentId, then resets", async () => {
    const { c, cloneProject, cb, fill } = setup();
    fill();
    await c.submit();
    expect(cloneProject).toHaveBeenCalledWith(
      {
        path: { projectId: P },
        header: { "If-Match": 'W/"e1"' },
        body: { newCode: "N-1", newName: "Bản sao", copyConfig: true, copyTemplates: false },
      },
      { intentId: "intent-1" },
    );
    expect(cb.onCloned).toHaveBeenCalledWith(created);
    expect(c.getState().draft).toEqual({ newCode: "", newName: "", copyConfig: true, copyTemplates: false });
  });

  it.each([
    ["blank code", " ", "x"],
    ["blank name", "x", "  "],
    ["long code", "c".repeat(41), "x"],
    ["long name", "x", "n".repeat(201)],
  ])("blocks %s without a bridge call", async (_l, code, name) => {
    const { c, cloneProject } = setup();
    c.setField("newCode", code);
    c.setField("newName", name);
    expect(c.getState().canSubmit).toBe(false);
    await c.submit();
    expect(cloneProject).not.toHaveBeenCalled();
  });

  it("is blocked when the gate is closed or the source etag is missing", async () => {
    const { c, fill, cloneProject, setEtag } = setup(okClone, { canSubmit: () => false });
    fill();
    await c.submit();
    const other = setup();
    other.fill();
    other.setEtag(null);
    await other.c.submit();
    expect(cloneProject).not.toHaveBeenCalled();
    expect(other.cloneProject).not.toHaveBeenCalled();
    setEtag(null);
  });

  it("reuses the intent on 5xx retry and renews it when the body changes", async () => {
    const { c, cloneProject, fill } = setup(fail(503, "UNAVAILABLE"));
    fill();
    await c.submit();
    expect(c.getState()).toMatchObject({ message: msg.retryable, retryable: true });
    expect(c.getState().draft.newCode).toBe("  N-1 ");
    await c.submit();
    c.setField("copyTemplates", true);
    await c.submit();
    expect(cloneProject.mock.calls.map((x) => x[1])).toEqual([
      { intentId: "intent-1" }, { intentId: "intent-1" }, { intentId: "intent-2" },
    ]);
  });

  it("reuses the intent after a 5xx while body and etag are unchanged, renews it when the etag changes", async () => {
    const { c, cloneProject, fill, setEtag } = setup(fail(503, "UNAVAILABLE"));
    fill();
    await c.submit();
    await c.submit();
    setEtag('W/"e2"');
    await c.submit();
    expect(cloneProject.mock.calls.map((x) => x[1])).toEqual([
      { intentId: "intent-1" }, { intentId: "intent-1" }, { intentId: "intent-2" },
    ]);
  });

  it("blocks submit with the stale etag until the source holds a different one", async () => {
    const { c, cloneProject, fill, setEtag } = setup(fail(409, "PRECONDITION_FAILED_STALE"));
    fill();
    await c.submit();
    expect(c.getState().canSubmit).toBe(false);
    await c.submit();
    expect(cloneProject).toHaveBeenCalledTimes(1);
    setEtag(null);
    expect(c.getState().canSubmit).toBe(false);
    setEtag('W/"e2"');
    expect(c.getState().canSubmit).toBe(true);
  });

  it("a thrown bridge call is retryable and keeps the draft", async () => {
    const { c, cloneProject, fill } = setup();
    cloneProject.mockRejectedValueOnce(new Error("offline"));
    fill();
    await c.submit();
    expect(c.getState()).toMatchObject({ message: msg.retryable, retryable: true });
    await c.submit();
    expect(cloneProject.mock.calls.map((x) => x[1])).toEqual([{ intentId: "intent-1" }, { intentId: "intent-1" }]);
  });

  it.each([[409, "PRECONDITION_FAILED_STALE"], [428, "PRECONDITION_REQUIRED"]])(
    "%s asks for a reload, keeps the draft and uses the new etag next time",
    async (status, code) => {
      const { c, cloneProject, cb, fill, setEtag } = setup(fail(status, code));
      fill();
      await c.submit();
      expect(c.getState().message).toBe(msg.stale);
      expect(cb.onStale).toHaveBeenCalledTimes(1);
      expect(c.getState().draft.newName).toBe(" Bản sao ");
      setEtag('W/"e2"');
      await c.submit();
      expect(cloneProject.mock.calls[1]![0].header).toEqual({ "If-Match": 'W/"e2"' });
      expect(cloneProject.mock.calls[1]![1]).toEqual({ intentId: "intent-2" });
    },
  );

  it("maps PROJECT_CODE_CONFLICT to newCode", async () => {
    const { c, fill } = setup(fail(409, "PROJECT_CODE_CONFLICT"));
    fill();
    await c.submit();
    expect(c.getState().fieldErrors).toEqual({ newCode: msg.codeConflict });
  });

  it("maps 422 pointers to fields and never shows server text", async () => {
    const { c, fill } = setup(fail(422, "VALIDATION_FAILED", {
      fieldErrors: [{ path: "/body/newCode", message: "server" }, { path: "/body/newName", message: "server" }],
    }));
    fill();
    await c.submit();
    expect(c.getState().fieldErrors).toEqual({ newCode: msg.invalidField, newName: msg.invalidField });
    expect(c.getState().message).toBeNull();
  });

  it("maps an unknown 422 pointer to a general message", async () => {
    const { c, fill } = setup(fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/body/copyConfig" }] }));
    fill();
    await c.submit();
    expect(c.getState().message).toBe(msg.validationFailed);
  });

  it("maps 403 to the clone-specific text", async () => {
    const { c, fill } = setup(fail(403, "FORBIDDEN"));
    fill();
    await c.submit();
    expect(c.getState().message).toBe("cần quyền quản trị tổ chức và quản lý dự án");
  });

  it("maps 404 and notifies onNotFound", async () => {
    const { c, fill, cb } = setup(fail(404, "NOT_FOUND"));
    fill();
    await c.submit();
    expect(c.getState().message).toBe(msg.notFound);
    expect(cb.onNotFound).toHaveBeenCalledTimes(1);
  });

  it("drops a late reply after dispose", async () => {
    const { c, cloneProject, cb, fill } = setup();
    let resolve!: (v: unknown) => void;
    cloneProject.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    fill();
    const p = c.submit();
    c.dispose();
    resolve(okClone);
    await p;
    expect(cb.onCloned).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from "vitest";
import { BasisProposeController, isRealDate, type BasisSource } from "./basis-propose-controller.js";
import type { BasisVersionItem } from "./basis-versions-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";

const ref = (n: number, projectId = P) => ({
  id: `r${n}`, projectId, sourceRevisionId: `s${n}`, code: `C${n}`, title: `Name ${n}`, category: "standard", ownerId: P,
  state: "APPROVED_ACTIVE", revision: n, etag: `e${n}`,
});
const src = (n: number): BasisSource => ({ id: `r${n}`, sourceRevisionId: `s${n}`, code: `C${n}`, name: `Name ${n}`, revision: n });
const refs = (items: unknown[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });
const version = (): BasisVersionItem => ({
  id: "b1", projectId: P, sequence: 1, state: "IN_REVIEW", sourceRevisionIds: ["s1"], assumptions: null,
  effectiveDate: "2026-03-01", createdBy: P, createdAt: "2026-03-01T00:00:00Z", revision: 1, etag: "e",
});
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({ statusCode, error: { code, message: code, retryable: false, ...extra } });

function setup(options: { canSubmit?: () => boolean } = {}) {
  const listReferences = vi.fn().mockResolvedValue(refs([ref(1), ref(2), ref(3)]));
  const createBasisVersion = vi.fn().mockResolvedValue({ result: version() });
  const basis = { prepend: vi.fn() };
  let n = 0;
  const c = new BasisProposeController({ shared: { listReferences, createBasisVersion } } as never, P, basis, { newIntentId: () => `intent-${++n}`, ...options });
  return { c, listReferences, createBasisVersion, basis };
}
function fill(c: BasisProposeController, ids = [1, 2]) {
  for (const i of ids) c.toggleSource(src(i));
  c.setEffectiveDate("2026-03-01");
}

describe("isRealDate", () => {
  it("accepts real dates only", () => {
    expect(isRealDate("2026-02-28")).toBe(true);
    expect(isRealDate("2024-02-29")).toBe(true);
    expect(isRealDate("2026-02-30")).toBe(false);
    expect(isRealDate("2026-2-3")).toBe(false);
    expect(isRealDate("")).toBe(false);
  });
});

describe("BasisProposeController", () => {
  it("queries APPROVED_ACTIVE with limit 100, follows nextCursor and drops other projects", async () => {
    const { c, listReferences } = setup();
    listReferences.mockResolvedValueOnce(refs([ref(1), ref(9, Q)], "cur=="));
    listReferences.mockResolvedValueOnce(refs([ref(2)]));
    await c.load();
    await c.loadMore();
    expect(listReferences.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { status: "APPROVED_ACTIVE", limit: 100 } });
    expect(listReferences.mock.calls[1]![0].query).toEqual({ status: "APPROVED_ACTIVE", limit: 100, cursor: "cur==" });
    expect(c.getState().sources.items).toEqual([src(1), src(2)]);
  });

  it("is submittable only with a selection, a real date and short assumptions", () => {
    const { c } = setup();
    expect(c.getState().canSubmit).toBe(false);
    c.toggleSource(src(1));
    expect(c.getState().canSubmit).toBe(false);
    c.setEffectiveDate("2026-02-30");
    expect(c.getState().canSubmit).toBe(false);
    expect(c.getState().fieldErrors["/effectiveDate"]).toBeDefined();
    c.setEffectiveDate("2026-03-01");
    expect(c.getState().canSubmit).toBe(true);
    c.setAssumptions("x".repeat(4001));
    expect(c.getState().canSubmit).toBe(false);
    expect(c.getState().fieldErrors["/assumptions"]).toBeDefined();
    c.setAssumptions("x".repeat(4000));
    expect(c.getState().canSubmit).toBe(true);
    c.toggleSource(src(1));
    expect(c.getState().canSubmit).toBe(false);
  });

  it("is not submittable while offline", () => {
    let online = true;
    const { c, createBasisVersion } = setup({ canSubmit: () => online });
    fill(c);
    expect(c.getState().canSubmit).toBe(true);
    online = false;
    expect(c.getState().canSubmit).toBe(false);
    void c.submit();
    expect(createBasisVersion).not.toHaveBeenCalled();
  });

  it("caps the selection at 100", () => {
    const { c } = setup();
    for (let i = 1; i <= 101; i++) c.toggleSource(src(i));
    expect(c.getState().selected).toHaveLength(100);
    expect(c.getState().atCap).toBe(true);
    c.toggleSource(src(1));
    expect(c.getState().atCap).toBe(false);
  });

  it("sends the ids in selection order, omits blank assumptions, and a double submit sends once", async () => {
    const { c, createBasisVersion } = setup();
    c.toggleSource(src(2));
    c.toggleSource(src(1));
    c.setEffectiveDate("2026-03-01");
    c.setAssumptions("   ");
    const p = c.submit();
    void c.submit();
    await p;
    expect(createBasisVersion).toHaveBeenCalledTimes(1);
    const [payload, options] = createBasisVersion.mock.calls[0]!;
    expect(payload).toEqual({ path: { projectId: P }, body: { sourceRevisionIds: ["s2", "s1"], effectiveDate: "2026-03-01" } });
    expect(payload.header).toBeUndefined();
    expect(options).toEqual({ intentId: "intent-1" });
  });

  it("includes non-blank assumptions", async () => {
    const { c, createBasisVersion } = setup();
    fill(c);
    c.setAssumptions("giả định");
    await c.submit();
    expect(createBasisVersion.mock.calls[0]![0].body.assumptions).toBe("giả định");
  });

  it("reuses the intent after a 5xx and renews it when the selection changes", async () => {
    const { c, createBasisVersion } = setup();
    fill(c);
    createBasisVersion.mockResolvedValueOnce(fail(503, "UNAVAILABLE", { retryable: true }));
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    expect(c.getState().message).toContain("thử lại");
    createBasisVersion.mockResolvedValueOnce(fail(500, "INTERNAL"));
    await c.submit();
    c.toggleSource(src(3));
    await c.submit();
    expect(createBasisVersion.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1", "intent-2"]);
  });

  it("treats a thrown call and OFFLINE as retryable under the same intent", async () => {
    const { c, createBasisVersion } = setup();
    fill(c);
    createBasisVersion.mockRejectedValueOnce(new Error("x"));
    await c.submit();
    createBasisVersion.mockResolvedValueOnce(fail(0, "OFFLINE"));
    await c.submit();
    expect(c.getState().retryable).toBe(true);
    await c.submit();
    expect(createBasisVersion.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1", "intent-1"]);
  });

  it("prepends the created version and resets the draft on 201", async () => {
    const { c, basis } = setup();
    fill(c);
    c.setAssumptions("a");
    await c.submit();
    expect(basis.prepend).toHaveBeenCalledWith(version());
    const s = c.getState();
    expect([s.selected, s.effectiveDate, s.assumptions]).toEqual([[], "", ""]);
  });

  it("marks the source at a 422 /sourceRevisionIds/1 pointer as inactive", async () => {
    const { c, createBasisVersion } = setup();
    fill(c);
    createBasisVersion.mockResolvedValueOnce(fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/sourceRevisionIds/1", code: "X" }] }));
    await c.submit();
    expect(c.getState().selected.map((s) => s.inactive)).toEqual([false, true]);
  });

  it("maps 422 /effectiveDate and /assumptions pointers to field errors", async () => {
    const { c, createBasisVersion } = setup();
    fill(c);
    createBasisVersion.mockResolvedValueOnce(fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/effectiveDate" }, { path: "/assumptions" }] }));
    await c.submit();
    expect(Object.keys(c.getState().fieldErrors).sort()).toEqual(["/assumptions", "/effectiveDate"]);
  });

  it("409 BASIS_SOURCE_NOT_ACTIVE shows the message and reloads the references", async () => {
    const { c, createBasisVersion, listReferences } = setup();
    await c.load();
    fill(c);
    createBasisVersion.mockResolvedValueOnce(fail(409, "BASIS_SOURCE_NOT_ACTIVE"));
    listReferences.mockResolvedValueOnce(refs([ref(1)]));
    await c.submit();
    expect(c.getState().message).toBe("có tài liệu căn cứ không còn hiệu lực");
    expect(listReferences).toHaveBeenCalledTimes(2);
    expect(c.getState().selected.map((s) => s.inactive)).toEqual([false, true]);
  });

  it.each([
    [409, "PROJECT_ARCHIVED", "dự án đã lưu trữ"],
    [403, "FORBIDDEN", "cần quyền ghi dự án"],
  ])("%i %s shows its message", async (status, code, message) => {
    const { c, createBasisVersion } = setup();
    fill(c);
    createBasisVersion.mockResolvedValueOnce(fail(status, code));
    await c.submit();
    expect(c.getState().message).toBe(message);
    expect(c.getState().retryable).toBe(false);
  });

  it("ignores a late response after dispose", async () => {
    const { c, createBasisVersion, basis } = setup();
    fill(c);
    let resolve!: (v: unknown) => void;
    createBasisVersion.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const p = c.submit();
    c.dispose();
    resolve({ result: version() });
    await p;
    expect(basis.prepend).not.toHaveBeenCalled();
  });

  it("does not prepend a version of another project", async () => {
    const { c, createBasisVersion, basis } = setup();
    fill(c);
    createBasisVersion.mockResolvedValueOnce({ result: { ...version(), projectId: Q } });
    await c.submit();
    expect(basis.prepend).not.toHaveBeenCalled();
  });
});

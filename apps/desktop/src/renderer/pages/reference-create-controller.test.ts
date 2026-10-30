import { describe, expect, it, vi } from "vitest";
import { ReferenceCreateController } from "./reference-create-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const ME = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";

const doc = (n: number, projectId = P) => ({
  id: `d${n}`, projectId, code: `D${n}`, name: `Doc ${n}`, sourceRevisionId: `s${n}`, state: "READY",
});
const member = (userId: string, roles: string[], active = true) => ({ userId, roles, active, revision: 1 });
const page = (items: unknown[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  statusCode, error: { code, message: "SERVER TEXT", retryable: false, ...extra },
});

function setup(userId: string | null = ME) {
  const listDocuments = vi.fn().mockResolvedValue(page([doc(1), doc(2)]));
  const listMembers = vi.fn().mockResolvedValue(page([
    member(ME, ["ENGINEER"]), member(OTHER, ["VIEWER"]), member("x", ["REVIEWER"], false), member("y", ["VIEWER", "REVIEWER"]),
  ]));
  const createReference = vi.fn().mockResolvedValue({ result: { id: "r", projectId: P } });
  const references = { reload: vi.fn().mockResolvedValue(undefined) };
  let n = 0;
  const c = new ReferenceCreateController(
    { shared: { listDocuments, listMembers, createReference, listReferences: vi.fn(), approveReference: vi.fn(), archiveReference: vi.fn() } },
    P, userId, references, { newIntentId: () => `intent-${++n}` },
  );
  return { c, listDocuments, listMembers, createReference, references };
}
async function filled(s = setup()) {
  await s.c.load();
  s.c.setSource("s1");
  s.c.setCode("  TCVN-1 ");
  s.c.setTitle(" Tiêu chuẩn ");
  s.c.setCategory("standard");
  return s;
}

describe("ReferenceCreateController", () => {
  it("loads READY documents with limit 100 and eligible owners, defaulting to the signed-in user", async () => {
    const { c, listDocuments, listMembers } = setup();
    await c.load();
    expect(listDocuments.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { status: "READY", limit: 100 } });
    expect(listMembers.mock.calls[0]![0]).toEqual({ path: { projectId: P }, query: { limit: 100 } });
    expect(c.getState().sources.map((s) => s.code)).toEqual(["D1", "D2"]);
    expect(c.getState().owners).toEqual([ME, "y"]);
    expect(c.getState().ownerId).toBe(ME);
  });

  it("leaves the owner empty when the user is not listed", async () => {
    const { c } = setup(OTHER);
    await c.load();
    expect(c.getState().ownerId).toBe("");
  });

  it("flags truncation and searches with q", async () => {
    const { c, listDocuments, listMembers } = setup();
    listDocuments.mockResolvedValueOnce(page([doc(1)], "cur"));
    listMembers.mockResolvedValueOnce(page([member(ME, ["ENGINEER"])], "cur"));
    await c.load();
    expect(c.getState().documentsTruncated).toBe(true);
    expect(c.getState().ownersTruncated).toBe(true);
    await c.setDocumentSearch(" abc ");
    expect(listDocuments.mock.calls[1]![0].query).toEqual({ status: "READY", limit: 100, q: "abc" });
    expect(c.getState().documentsTruncated).toBe(false);
  });

  it("is submittable only with all required fields and sends a trimmed body without blanks", async () => {
    const s = setup();
    await s.c.load();
    expect(s.c.getState().canSubmit).toBe(false);
    s.c.setSource("s1");
    s.c.setCode("   ");
    s.c.setTitle("t");
    s.c.setCategory("bim");
    expect(s.c.getState().canSubmit).toBe(false);
    s.c.setCode(" C ");
    s.c.setDiscipline("  ");
    expect(s.c.getState().canSubmit).toBe(true);
    await s.c.submit();
    expect(s.createReference).toHaveBeenCalledWith(
      { path: { projectId: P }, body: { sourceRevisionId: "s1", code: "C", title: "t", category: "bim", ownerId: ME } },
      { intentId: "intent-1" },
    );
  });

  it("accepts long code and title (no client cap)", async () => {
    const s = await filled();
    s.c.setCode("c".repeat(500));
    s.c.setTitle("t".repeat(5000));
    expect(s.c.getState().canSubmit).toBe(true);
  });

  it("sends discipline and effectiveDate when set", async () => {
    const s = await filled();
    s.c.setDiscipline(" Kết cấu ");
    s.c.setEffectiveDate("2026-03-01");
    await s.c.submit();
    expect(s.createReference.mock.calls[0]![0].body).toMatchObject({ discipline: "Kết cấu", effectiveDate: "2026-03-01" });
  });

  it("reuses the intent on a 5xx retry and mints a new one after an edit", async () => {
    const s = await filled();
    s.createReference.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    await s.c.submit();
    expect(s.c.getState().retryable).toBe(true);
    expect(s.c.getState().message).toContain("thử lại");
    expect(s.c.getState().code).toBe("  TCVN-1 ");
    s.createReference.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    await s.c.submit();
    s.c.setTitle("khác");
    await s.c.submit();
    expect(s.createReference.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1", "intent-2"]);
  });

  it("treats a thrown transport error as retryable", async () => {
    const s = await filled();
    s.createReference.mockRejectedValueOnce(new Error("x"));
    await s.c.submit();
    expect(s.c.getState().retryable).toBe(true);
  });

  it("ignores a double submit while saving", async () => {
    const s = await filled();
    let release!: (v: unknown) => void;
    s.createReference.mockReturnValueOnce(new Promise((r) => (release = r)));
    const first = s.c.submit();
    void s.c.submit();
    expect(s.createReference).toHaveBeenCalledTimes(1);
    release({ result: { id: "r", projectId: P } });
    await first;
  });

  it("on 201 reloads the list with the notice and reports done", async () => {
    const s = await filled();
    await s.c.submit();
    expect(s.references.reload).toHaveBeenCalledWith("đã gửi duyệt TCVN-1");
    expect(s.c.getState().done).toBe(true);
  });

  const cases: [string, ReturnType<typeof fail>, string, string][] = [
    ["code conflict", fail(409, "REFERENCE_CODE_CONFLICT"), "/code", "mã tài liệu căn cứ đang được dùng"],
    ["source not found", fail(422, "SOURCE_NOT_FOUND"), "/sourceRevisionId", "tài liệu nguồn không còn"],
    ["owner not eligible", fail(422, "OWNER_NOT_ELIGIBLE"), "/ownerId", "người phụ trách phải là thành viên có quyền ghi"],
    ["validation pointer", fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/title", code: "x", message: "SERVER TEXT" }] }), "/title", "không hợp lệ"],
  ];
  it.each(cases)("maps %s to its field", async (_n, frame, path, text) => {
    const s = await filled();
    s.createReference.mockResolvedValueOnce(frame);
    await s.c.submit();
    expect(s.c.getState().fieldErrors[path]).toContain(text);
    expect(JSON.stringify(s.c.getState())).not.toContain("SERVER TEXT");
    // a 4xx verdict ends the intent
    await s.c.submit();
    expect(s.createReference.mock.calls[1]![1].intentId).toBe("intent-2");
  });

  it("puts an unknown validation pointer in the form message", async () => {
    const s = await filled();
    s.createReference.mockResolvedValueOnce(fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/nope", code: "x", message: "m" }] }));
    await s.c.submit();
    expect(s.c.getState().message).toBe("Dữ liệu không hợp lệ.");
    expect(s.c.getState().fieldErrors).toEqual({});
  });

  it("maps 403 to a permission message", async () => {
    const s = await filled();
    s.createReference.mockResolvedValueOnce(fail(403, "FORBIDDEN"));
    await s.c.submit();
    expect(s.c.getState().message).toBe("cần quyền ghi trong dự án");
  });

  it("SOURCE_NOT_READY reloads documents and a new pick gets a new intent", async () => {
    const s = await filled();
    s.createReference.mockResolvedValueOnce(fail(409, "SOURCE_NOT_READY"));
    s.listDocuments.mockResolvedValueOnce(page([doc(2)]));
    await s.c.submit();
    expect(s.c.getState().message).toBe("tài liệu nguồn chưa sẵn sàng");
    expect(s.listDocuments).toHaveBeenCalledTimes(2);
    expect(s.c.getState().sourceRevisionId).toBe("");
    s.c.setSource("s2");
    await s.c.submit();
    expect(s.createReference.mock.calls[1]![1].intentId).toBe("intent-2");
  });

  it("keeps the source when the reload still lists it", async () => {
    const s = await filled();
    s.createReference.mockResolvedValueOnce(fail(422, "SOURCE_NOT_FOUND"));
    await s.c.submit();
    expect(s.c.getState().sourceRevisionId).toBe("s1");
  });

  it("keeps the chosen source when error recovery cannot reload documents", async () => {
    const s = await filled();
    s.listDocuments.mockResolvedValueOnce(page([doc(2)]));
    await s.c.setDocumentSearch("D2");
    s.createReference.mockResolvedValueOnce(fail(409, "SOURCE_NOT_READY"));
    s.listDocuments.mockRejectedValueOnce(new Error("offline"));
    await s.c.submit();
    expect(s.c.getState().sourcesError).toBe(true);
    expect(s.c.getState().sourceRevisionId).toBe("s1");
  });

  it("an obsolete error-recovery reload cannot clear a source retained across searches", async () => {
    const s = await filled();
    let release!: (v: ReturnType<typeof page>) => void;
    s.createReference.mockResolvedValueOnce(fail(409, "SOURCE_NOT_READY"));
    s.listDocuments.mockReturnValueOnce(new Promise((r) => (release = r)));
    const pending = s.c.submit();
    await Promise.resolve();
    s.listDocuments.mockResolvedValueOnce(page([doc(2)]));
    await s.c.setDocumentSearch("D2");
    release(page([]));
    await pending;
    expect(s.c.getState().sources.map((source) => source.sourceRevisionId)).toEqual(["s2"]);
    expect(s.c.getState().sourceRevisionId).toBe("s1");
  });

  it("error recovery does not clear a new selection made while the reload is pending", async () => {
    const s = await filled();
    let release!: (v: ReturnType<typeof page>) => void;
    s.createReference.mockResolvedValueOnce(fail(409, "SOURCE_NOT_READY"));
    s.listDocuments.mockReturnValueOnce(new Promise((r) => (release = r)));
    const pending = s.c.submit();
    await Promise.resolve();
    s.c.setSource("s2");
    release(page([doc(1)]));
    await pending;
    expect(s.c.getState().sourceRevisionId).toBe("s2");
    await s.c.submit();
    expect(s.createReference.mock.calls[1]![0].body.sourceRevisionId).toBe("s2");
    expect(s.createReference.mock.calls[1]![1].intentId).toBe("intent-2");
  });

  it("PROJECT_ARCHIVED disables the form for good", async () => {
    const s = await filled();
    s.createReference.mockResolvedValueOnce(fail(409, "PROJECT_ARCHIVED"));
    await s.c.submit();
    expect(s.c.getState().archived).toBe(true);
    expect(s.c.getState().canSubmit).toBe(false);
    await s.c.submit();
    expect(s.createReference).toHaveBeenCalledTimes(1);
  });

  it("dispose makes late replies no-ops", async () => {
    const s = await filled();
    let release!: (v: unknown) => void;
    s.createReference.mockReturnValueOnce(new Promise((r) => (release = r)));
    const p = s.c.submit();
    s.c.dispose();
    release({ result: { id: "r", projectId: P } });
    await p;
    expect(s.references.reload).not.toHaveBeenCalled();
    expect(s.c.getState().done).toBe(false);
  });
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectReferencesView } from "./project-references.js";

const P = "11111111-1111-4111-8111-111111111111";
const ME = "22222222-2222-4222-8222-222222222222";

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

const ref = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  id, projectId: P, code: `C-${id}`, title: `T ${id}`, category: "bim", state, etag: `etag-${id}`,
  sourceRevisionId: `s-${id}`, ownerId: "owner", ...extra,
});
const page = (items: unknown[]) => ({ result: { items, nextCursor: null } });
const fail = (statusCode: number, code: string) => ({ statusCode, error: { code, message: "SERVER TEXT", retryable: false } });
const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === text);
const buttons = (text: string) => [...container.querySelectorAll("button")].filter((b) => b.textContent === text);
async function typeNote(value: string) {
  const el = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function mount(items: unknown[][], approveReference = vi.fn().mockResolvedValue({ result: { id: "a" } }), pid = P) {
  const listReferences = vi.fn();
  for (const i of items) listReferences.mockResolvedValueOnce(page(i));
  listReferences.mockResolvedValue(page(items[items.length - 1]!));
  const api = { shared: { listReferences, approveReference, archiveReference: vi.fn(), createReference: vi.fn(), listDocuments: vi.fn(), listMembers: vi.fn() } };
  await act(async () => root.render(<ProjectReferencesView api={api} projectId={pid} userId={ME} />));
  return { api, approveReference, listReferences };
}

describe("reference decisions", () => {
  it("shows actions only on IN_REVIEW rows not owned by the user", async () => {
    await mount([[ref("1", "IN_REVIEW"), ref("2", "APPROVED_ACTIVE"), ref("3", "IN_REVIEW", { ownerId: ME }), ref("4", "DRAFT")]]);
    expect(buttons("duyệt")).toHaveLength(1);
    expect(buttons("từ chối")).toHaveLength(1);
  });

  it("approves, reloads, and announces after the form unmounts", async () => {
    const superseded = ref("0", "SUPERSEDED", { code: "C-1" });
    const { approveReference, listReferences } = await mount([[ref("1", "IN_REVIEW"), ref("0", "APPROVED_ACTIVE", { code: "C-1" })], [ref("1", "APPROVED_ACTIVE"), superseded]]);
    await act(async () => button("duyệt")!.click());
    expect((button("Xác nhận duyệt") as HTMLButtonElement).disabled).toBe(true);
    await typeNote("đạt");
    await act(async () => button("Xác nhận duyệt")!.click());
    expect(approveReference.mock.calls[0]![0]).toMatchObject({
      path: { projectId: P, referenceId: "1" }, header: { "If-Match": "etag-1" }, body: { decision: "APPROVE", revisionId: "s-1", note: "đạt" },
    });
    expect(listReferences).toHaveBeenCalledTimes(2);
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector('[role="status"]')!.textContent).toBe("đã duyệt C-1");
    expect(container.textContent).toContain("Đã duyệt, đang áp dụng");
    expect(container.textContent).toContain("Đã thay thế");
  });

  it("shows a stale message, reloads, and the next submit uses a new intent", async () => {
    const approveReference = vi.fn().mockResolvedValueOnce(fail(409, "PRECONDITION_FAILED_STALE")).mockResolvedValue({ result: {} });
    await mount([[ref("1", "IN_REVIEW")], [ref("1", "IN_REVIEW", { etag: "etag-new" })]], approveReference);
    await act(async () => button("từ chối")!.click());
    await typeNote("sai");
    await act(async () => button("Xác nhận từ chối")!.click());
    expect(container.querySelector('[role="status"]')!.textContent).toBe("tài liệu căn cứ đã thay đổi");
    await act(async () => button("từ chối")!.click());
    await typeNote("sai");
    await act(async () => button("Xác nhận từ chối")!.click());
    expect(approveReference.mock.calls[1]![0].header).toEqual({ "If-Match": "etag-new" });
    expect(approveReference.mock.calls[1]![1].intentId).not.toBe(approveReference.mock.calls[0]![1].intentId);
  });

  it("opening a second row form closes the first", async () => {
    await mount([[ref("1", "IN_REVIEW"), ref("2", "IN_REVIEW")]]);
    const [first, second] = buttons("duyệt");
    await act(async () => first!.click());
    await typeNote("a");
    await act(async () => second!.click());
    expect(container.querySelectorAll("textarea")).toHaveLength(1);
    expect(container.querySelector("textarea")!.value).toBe("");
  });

  it("ignores a late reply after unmount", async () => {
    let resolve!: (v: unknown) => void;
    const approveReference = vi.fn().mockReturnValue(new Promise((r) => (resolve = r)));
    const { listReferences } = await mount([[ref("1", "IN_REVIEW")]], approveReference);
    await act(async () => button("duyệt")!.click());
    await typeNote("ok");
    await act(async () => button("Xác nhận duyệt")!.click());
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => resolve({ result: {} }));
    expect(listReferences).toHaveBeenCalledTimes(1);
  });

  it("drops the form when the project changes", async () => {
    const { api } = await mount([[ref("1", "IN_REVIEW")]]);
    await act(async () => button("duyệt")!.click());
    await act(async () => root.render(<ProjectReferencesView api={api as never} projectId={ME} userId={ME} />));
    expect(container.querySelector("textarea")).toBeNull();
  });
});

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
async function typeReason(value: string) {
  const el = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function mount(items: unknown[][], archiveReference = vi.fn().mockResolvedValue({ result: { id: "a" } }), pid = P) {
  const listReferences = vi.fn();
  for (const i of items) listReferences.mockResolvedValueOnce(page(i));
  listReferences.mockResolvedValue(page(items[items.length - 1]!));
  const approveReference = vi.fn().mockResolvedValue({ result: { id: "a" } });
  const api = { shared: { listReferences, approveReference, archiveReference, createReference: vi.fn(), listDocuments: vi.fn(), listMembers: vi.fn() } };
  await act(async () => root.render(<ProjectReferencesView api={api} projectId={pid} userId={ME} />));
  return { api, archiveReference, listReferences };
}
const status = () => container.querySelector('[role="status"]')!.textContent;

describe("reference archive", () => {
  it("shows lưu trữ on DRAFT, IN_REVIEW and APPROVED_ACTIVE rows only", async () => {
    await mount([[ref("1", "DRAFT"), ref("2", "IN_REVIEW"), ref("3", "APPROVED_ACTIVE"), ref("4", "SUPERSEDED"), ref("5", "ARCHIVED")]]);
    expect(buttons("lưu trữ")).toHaveLength(3);
  });

  it("warns about basis proposals only for APPROVED_ACTIVE", async () => {
    await mount([[ref("1", "DRAFT"), ref("2", "APPROVED_ACTIVE")]]);
    await act(async () => buttons("lưu trữ")[0]!.click());
    expect(container.textContent).not.toContain("đề xuất căn cứ");
    await act(async () => buttons("lưu trữ")[1]!.click());
    expect(container.textContent).toContain("đề xuất căn cứ");
  });

  it("archives with If-Match, reloads and announces", async () => {
    const { archiveReference, listReferences } = await mount([[ref("1", "APPROVED_ACTIVE")], [ref("1", "ARCHIVED")]]);
    await act(async () => button("lưu trữ")!.click());
    expect((button("Xác nhận lưu trữ") as HTMLButtonElement).disabled).toBe(true);
    await typeReason("hết hạn");
    await act(async () => button("Xác nhận lưu trữ")!.click());
    expect(archiveReference.mock.calls[0]![0]).toMatchObject({
      path: { projectId: P, referenceId: "1" }, header: { "If-Match": "etag-1" }, body: { reason: "hết hạn" },
    });
    expect(listReferences).toHaveBeenCalledTimes(2);
    expect(container.querySelector("textarea")).toBeNull();
    expect(status()).toBe("đã lưu trữ C-1");
    expect(container.textContent).toContain("Đã lưu trữ");
  });

  it("shows the stale message, reloads, and renews the intent with the new etag", async () => {
    const archiveReference = vi.fn().mockResolvedValueOnce(fail(409, "PRECONDITION_FAILED_STALE")).mockResolvedValue({ result: {} });
    await mount([[ref("1", "DRAFT")], [ref("1", "DRAFT", { etag: "etag-new" })]], archiveReference);
    await act(async () => button("lưu trữ")!.click());
    await typeReason("x");
    await act(async () => button("Xác nhận lưu trữ")!.click());
    expect(status()).toBe("tài liệu căn cứ đã thay đổi");
    await act(async () => button("lưu trữ")!.click());
    await typeReason("x");
    await act(async () => button("Xác nhận lưu trữ")!.click());
    expect(archiveReference.mock.calls[1]![0].header).toEqual({ "If-Match": "etag-new" });
    expect(archiveReference.mock.calls[1]![1].intentId).not.toBe(archiveReference.mock.calls[0]![1].intentId);
  });

  it("maps 403 and keeps the reason", async () => {
    await mount([[ref("1", "DRAFT")]], vi.fn().mockResolvedValue(fail(403, "FORBIDDEN")));
    await act(async () => button("lưu trữ")!.click());
    await typeReason("x");
    await act(async () => button("Xác nhận lưu trữ")!.click());
    expect(container.textContent).toContain("cần quyền quản lý dự án");
    expect(container.querySelector("textarea")!.value).toBe("x");
  });

  it("opening archive closes an approve form on another row", async () => {
    await mount([[ref("1", "IN_REVIEW"), ref("2", "DRAFT")]]);
    await act(async () => button("duyệt")!.click());
    await typeReason("a");
    await act(async () => buttons("lưu trữ")[1]!.click());
    expect(container.querySelectorAll("textarea")).toHaveLength(1);
    expect(container.querySelector("textarea")!.value).toBe("");
    expect(button("Xác nhận duyệt")).toBeUndefined();
  });

  it("ignores a late reply after unmount", async () => {
    let resolve!: (v: unknown) => void;
    const archiveReference = vi.fn().mockReturnValue(new Promise((r) => (resolve = r)));
    const { listReferences } = await mount([[ref("1", "DRAFT")]], archiveReference);
    await act(async () => button("lưu trữ")!.click());
    await typeReason("x");
    await act(async () => button("Xác nhận lưu trữ")!.click());
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => resolve({ result: {} }));
    expect(listReferences).toHaveBeenCalledTimes(1);
  });

  it("drops the form when the project changes", async () => {
    const { api } = await mount([[ref("1", "DRAFT")]]);
    await act(async () => button("lưu trữ")!.click());
    await act(async () => root.render(<ProjectReferencesView api={api as never} projectId={ME} userId={ME} />));
    expect(container.querySelector("textarea")).toBeNull();
  });
});

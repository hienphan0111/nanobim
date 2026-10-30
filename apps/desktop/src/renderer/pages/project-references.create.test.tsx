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

const page = (items: unknown[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });
const fail = (statusCode: number, code: string) => ({ statusCode, error: { code, message: "SERVER TEXT", retryable: false } });

async function mount(createReference = vi.fn().mockResolvedValue({ result: { id: "r", projectId: P } })) {
  const listReferences = vi.fn().mockResolvedValue(page([]));
  const listDocuments = vi.fn().mockResolvedValue(page([
    { id: "d1", projectId: P, code: "D1", name: "Doc 1", sourceRevisionId: "s1", state: "READY" },
  ], "cur"));
  const listMembers = vi.fn().mockResolvedValue(page([
    { userId: ME, roles: ["ENGINEER"], active: true, revision: 1 },
    { userId: "viewer", roles: ["VIEWER"], active: true, revision: 1 },
  ]));
  const api = { shared: { listReferences, listDocuments, listMembers, createReference } };
  await act(async () => root.render(<ProjectReferencesView api={api} projectId={P} userId={ME} />));
  return { api, createReference, listReferences, listDocuments };
}
const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === text)!;
const field = <T extends HTMLElement>(label: string) =>
  [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector<T>("input, select")!;
async function type(el: HTMLElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function pick(el: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function open() {
  await act(async () => button("thêm tài liệu căn cứ").click());
}
async function fillForm() {
  await pick(field<HTMLSelectElement>("Tài liệu nguồn"), "s1");
  await type(field("Mã"), "TCVN-1");
  await type(field("Tiêu đề"), "Tiêu chuẩn");
  await pick(field<HTMLSelectElement>("Loại"), "standard");
}
const submit = () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!;

describe("create reference form", () => {
  it("renders the labelled form, truncation note, owner default and dual-control hint", async () => {
    await mount();
    await open();
    expect(container.textContent).toContain("chỉ hiện 100 tài liệu đầu, dùng tìm kiếm");
    expect(container.textContent).toContain("tiêu chuẩn");
    expect(container.textContent).toContain("không thể duyệt");
    const owner = field<HTMLSelectElement>("Người phụ trách");
    expect(owner.value).toBe(ME);
    expect(owner.textContent).toContain(`${ME} (bạn)`);
    expect(owner.textContent).not.toContain("viewer");
    expect(submit().disabled).toBe(true);
  });

  it("searches documents with q", async () => {
    const { listDocuments } = await mount();
    await open();
    await type(field("Tìm tài liệu nguồn"), "abc");
    await act(async () => button("Tìm tài liệu").click());
    expect(listDocuments.mock.calls.at(-1)![0].query).toEqual({ status: "READY", limit: 100, q: "abc" });
  });

  it("closes on success and announces the notice after the reload", async () => {
    const { createReference, listReferences } = await mount();
    await open();
    await fillForm();
    expect(submit().disabled).toBe(false);
    await act(async () => submit().click());
    expect(createReference).toHaveBeenCalledTimes(1);
    expect(container.querySelector("form[aria-label='Thêm tài liệu căn cứ']")).toBeNull();
    expect(listReferences).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"]')!.textContent).toBe("đã gửi duyệt TCVN-1");
  });

  it("links a field error through aria-describedby and never shows server text", async () => {
    await mount(vi.fn().mockResolvedValue(fail(409, "REFERENCE_CODE_CONFLICT")));
    await open();
    await fillForm();
    await act(async () => submit().click());
    const code = field<HTMLInputElement>("Mã");
    expect(document.getElementById(code.getAttribute("aria-describedby")!)!.textContent).toBe("mã tài liệu căn cứ đang được dùng");
    expect(container.textContent).not.toContain("SERVER TEXT");
  });

  it("disables the form when the project is archived", async () => {
    await mount(vi.fn().mockResolvedValue(fail(409, "PROJECT_ARCHIVED")));
    await open();
    await fillForm();
    await act(async () => submit().click());
    expect(container.textContent).toContain("dự án đã lưu trữ");
    expect(field<HTMLInputElement>("Mã").disabled).toBe(true);
    expect(submit().disabled).toBe(true);
  });

  it("cancel closes the form without a request", async () => {
    const { createReference } = await mount();
    await open();
    await act(async () => button("Hủy").click());
    expect(container.querySelector("form[aria-label='Thêm tài liệu căn cứ']")).toBeNull();
    expect(createReference).not.toHaveBeenCalled();
  });

  it("a reply arriving after unmount changes nothing", async () => {
    let release!: (v: unknown) => void;
    const createReference = vi.fn().mockReturnValue(new Promise((r) => (release = r)));
    const { listReferences } = await mount(createReference);
    await open();
    await fillForm();
    await act(async () => submit().click());
    await act(async () => root.render(<div />));
    await act(async () => release({ result: { id: "r", projectId: P } }));
    expect(listReferences).toHaveBeenCalledTimes(1);
  });

  it("changing project discards the form and ignores its pending create reply", async () => {
    let release!: (v: unknown) => void;
    const createReference = vi.fn().mockReturnValue(new Promise((r) => (release = r)));
    const { api, listReferences } = await mount(createReference);
    await open();
    await fillForm();
    await act(async () => submit().click());
    await act(async () => root.render(<ProjectReferencesView api={api} projectId={ME} userId={ME} />));
    expect(container.querySelector("form[aria-label='Thêm tài liệu căn cứ']")).toBeNull();
    expect(listReferences).toHaveBeenCalledTimes(2);
    await act(async () => release({ result: { id: "r", projectId: P } }));
    expect(listReferences).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"]')!.textContent).toBe("");
  });
});

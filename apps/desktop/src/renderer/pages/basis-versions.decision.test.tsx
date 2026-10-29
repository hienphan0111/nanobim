// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreferencesStore } from "../preferences-store.js";
import { BasisVersionsSection } from "./basis-versions.js";
import type { BasisVersionItem } from "./basis-versions-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const ME = "99999999-9999-4999-8999-999999999999";
const OTHER = "abcdef12-3456-4789-8abc-def123456789";
const basis = (id: string, over: Partial<BasisVersionItem> = {}): BasisVersionItem => ({
  id, projectId: P, sequence: 3, state: "IN_REVIEW", sourceRevisionIds: [P], assumptions: null,
  effectiveDate: "2026-02-03", createdBy: OTHER, createdAt: "2026-01-01T23:30:00Z", revision: 1, etag: `etag-${id}`, ...over,
});
const ok = (items: BasisVersionItem[]) => ({ result: { items, nextCursor: null } });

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

const btn = (label: string) => [...container.querySelectorAll("tbody button")].find((b) => b.textContent === label);
const click = (el: Element | undefined) => act(async () => el!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
async function type(value: string) {
  const area = container.querySelector("tbody textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function mount(listBasisVersions: ReturnType<typeof vi.fn>, approveBasis = vi.fn(), userId: string | null = ME) {
  const api = { shared: { listBasisVersions, approveBasis, listReferences: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) } } as never;
  await act(async () => root.render(<BasisVersionsSection api={api} projectId={P} userId={userId} preferences={new PreferencesStore()} blocked={false} canSubmit={() => true} />));
}

describe("basis decision actions", () => {
  it("shows buttons only on IN_REVIEW rows not created by the user; shows them when userId is null", async () => {
    const list = vi.fn().mockResolvedValue(ok([basis("a"), basis("b", { createdBy: ME }), basis("c", { state: "SUPERSEDED" })]));
    await mount(list);
    expect(container.querySelectorAll("tbody button")).toHaveLength(2);
    expect(btn("duyệt")).toBeDefined();
    expect(btn("từ chối")).toBeDefined();
    await act(async () => container.remove());
    document.body.append(container);
    await mount(list, vi.fn(), null);
    expect([...container.querySelectorAll("tbody button")].filter((b) => b.textContent === "duyệt")).toHaveLength(2);
  });

  it("approves with the row etag, reloads and shows the new states; a double click sends once", async () => {
    const list = vi.fn()
      .mockResolvedValueOnce(ok([basis("a"), basis("old", { state: "APPROVED_ACTIVE" })]))
      .mockResolvedValueOnce(ok([basis("a", { state: "APPROVED_ACTIVE" }), basis("old", { state: "SUPERSEDED" })]));
    const approve = vi.fn().mockResolvedValue({ result: { id: "r" } });
    await mount(list, approve);
    await click(btn("duyệt"));
    expect(container.querySelector("tbody label")!.textContent).toContain("Ghi chú");
    expect((btn("Xác nhận duyệt") as HTMLButtonElement).disabled).toBe(true);
    await type(" đạt ");
    const confirm = btn("Xác nhận duyệt")!;
    await act(async () => {
      confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      confirm.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0]).toEqual({
      path: { projectId: P, versionId: "a" }, header: { "If-Match": "etag-a" }, body: { decision: "APPROVE", revisionId: "a", note: "đạt" },
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Đã duyệt, đang áp dụng");
    expect(container.textContent).toContain("Đã thay thế");
  });

  it("links an error through aria-describedby and announces it in a live region", async () => {
    const approve = vi.fn().mockResolvedValue({ statusCode: 422, error: { code: "VALIDATION_FAILED", message: "x", retryable: false } });
    await mount(vi.fn().mockResolvedValue(ok([basis("a")])), approve);
    await click(btn("từ chối"));
    await type("lý do");
    await click(btn("Xác nhận từ chối"));
    const area = container.querySelector("tbody textarea")!;
    const errorId = area.getAttribute("aria-describedby")!;
    expect(container.querySelector(`[id="${errorId}"]`)!.textContent).toContain("2000");
    expect(container.querySelector(`tbody [aria-live="polite"]`)).not.toBeNull();
  });

  it("announces a stale verdict after the list reload unmounts the form", async () => {
    const list = vi.fn().mockResolvedValue(ok([basis("a")]));
    const approve = vi.fn().mockResolvedValue({ statusCode: 409, error: { code: "BASIS_STATE_INVALID", message: "x", retryable: false } });
    await mount(list, approve);
    await click(btn("duyệt"));
    await type("đạt");
    await click(btn("Xác nhận duyệt"));
    expect(list).toHaveBeenCalledTimes(2);
    const live = [...container.querySelectorAll('[role="status"][aria-live="polite"]')].map((e) => e.textContent);
    expect(live).toContain("căn cứ đã thay đổi");
  });

  it("switching decision discards the note", async () => {
    await mount(vi.fn().mockResolvedValue(ok([basis("a")])));
    await click(btn("duyệt"));
    await type("abc");
    await click(btn("từ chối"));
    expect(container.querySelector<HTMLTextAreaElement>("tbody textarea")!.value).toBe("");
    expect(btn("Xác nhận từ chối")).toBeDefined();
    expect(container.querySelectorAll("tbody textarea")).toHaveLength(1);
  });
});

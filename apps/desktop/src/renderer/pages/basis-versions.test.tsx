// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreferencesStore } from "../preferences-store.js";
import type { BasisProposeApi } from "./basis-propose-controller.js";
import type { BasisDecisionApi } from "./basis-decision-controller.js";
import { BasisVersionsSection } from "./basis-versions.js";
import type { BasisVersionItem, BasisVersionsApi } from "./basis-versions-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const ME = "99999999-9999-4999-8999-999999999999";
const OTHER = "abcdef12-3456-4789-8abc-def123456789";

const basis = (id: string, over: Partial<BasisVersionItem> = {}): BasisVersionItem => ({
  id, projectId: P, sequence: 3, state: "IN_REVIEW", sourceRevisionIds: [P, Q], assumptions: null,
  effectiveDate: "2026-02-03", createdBy: OTHER, createdAt: "2026-01-01T23:30:00Z", revision: 1, etag: "e", ...over,
});
const ok = (items: BasisVersionItem[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });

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

const text = () => container.textContent ?? "";
const buttons = () => [...container.querySelectorAll("button")];
async function mount(listBasisVersions: ReturnType<typeof vi.fn>, preferences = new PreferencesStore(), projectId = P) {
  const api = { shared: { listBasisVersions, listReferences: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) } } as unknown as BasisVersionsApi & BasisProposeApi & BasisDecisionApi;
  await act(async () => root.render(<BasisVersionsSection api={api} projectId={projectId} userId={ME} preferences={preferences} blocked={false} canSubmit={() => true} />));
}

describe("BasisVersionsSection", () => {
  it("renders the 7 fields per row", async () => {
    const preferences = new PreferencesStore();
    preferences.set({ ...preferences.getState(), timezoneDisplay: "Asia/Ho_Chi_Minh" });
    await mount(vi.fn().mockResolvedValue(ok([basis("a", { assumptions: "x".repeat(200) })])), preferences);
    const cells = [...container.querySelectorAll("tbody td")].map((c) => c.textContent);
    expect(cells[0]).toBe("3");
    expect(cells[1]).toBe("Đang xem xét");
    expect(cells[2]).toBe("2026-02-03");
    expect(cells[3]).toBe("2");
    expect(cells[4]).toBe(`${"x".repeat(80)}…`);
    expect(container.querySelectorAll("tbody td")[4]!.getAttribute("title")).toBe("x".repeat(200));
    expect(cells[5]).toBe("abcdef12");
    expect(container.querySelector("span[title]")!.getAttribute("title")).toBe(OTHER);
    expect(cells[6]).toBe("2026-01-02 06:30:00");
    await act(async () => preferences.set({ ...preferences.getState(), timezoneDisplay: "UTC" }));
    expect([...container.querySelectorAll("tbody td")][6]!.textContent).toBe("2026-01-01 23:30:00");
  });

  it("shows — for null assumptions and 'bạn' for the current user", async () => {
    await mount(vi.fn().mockResolvedValue(ok([basis("a", { createdBy: ME })])));
    const cells = [...container.querySelectorAll("tbody td")].map((c) => c.textContent);
    expect(cells[4]).toBe("—");
    expect(cells[5]).toBe("bạn");
  });

  it("labels each known state and shows an unknown state raw with the neutral label", async () => {
    const items = (["APPROVED_ACTIVE", "SUPERSEDED", "REJECTED", "ARCHIVED_X"] as const).map((state, i) =>
      basis(String(i), { state: state as BasisVersionItem["state"] }));
    await mount(vi.fn().mockResolvedValue(ok(items)));
    expect(text()).toContain("Đã duyệt, đang áp dụng");
    expect(text()).toContain("Đã thay thế");
    expect(text()).toContain("Đã từ chối");
    expect(text()).toContain("ARCHIVED_X (Không xác định)");
  });

  it("does not render items from another project", async () => {
    await mount(vi.fn().mockResolvedValue(ok([basis("a"), basis("b", { projectId: Q, sequence: 77 })])));
    expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
  });

  it("load more appends and disappears when nextCursor is null", async () => {
    const list = vi.fn().mockResolvedValueOnce(ok([basis("a")], "c1")).mockResolvedValueOnce(ok([basis("b")]));
    await mount(list);
    const more = buttons().find((b) => b.textContent === "Tải thêm")!;
    await act(async () => more.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(list.mock.calls[1]![0].query).toEqual({ limit: 50, cursor: "c1" });
    expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(buttons().find((b) => b.textContent === "Tải thêm")).toBeUndefined();
  });

  it("shows the message for an error frame and the retryable one offline", async () => {
    await mount(vi.fn().mockResolvedValue({ statusCode: 500, error: { code: "BOOM" } }));
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("Không thể tải danh sách căn cứ dự án.");
    await mount(vi.fn().mockResolvedValue({ error: { code: "OFFLINE" } }), new PreferencesStore(), Q);
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("Không thể tải danh sách căn cứ dự án, vui lòng thử lại.");
  });

  it("discards a late page after a project switch", async () => {
    let resolve!: (v: unknown) => void;
    const first = vi.fn().mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    const api = { shared: { listBasisVersions: first, listReferences: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) } } as unknown as BasisVersionsApi & BasisProposeApi & BasisDecisionApi;
    const prefs = new PreferencesStore();
    await act(async () => root.render(<BasisVersionsSection api={api} projectId={P} userId={ME} preferences={prefs} blocked={false} canSubmit={() => true} />));
    await act(async () => root.render(<BasisVersionsSection api={api} projectId={Q} userId={ME} preferences={prefs} blocked={false} canSubmit={() => true} />));
    await act(async () => resolve(ok([basis("late")])));
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
  });
});

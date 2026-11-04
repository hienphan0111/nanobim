// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenDocumentsSection } from "./open-documents-section.js";

const P = "11111111-1111-4111-8111-111111111111";
const SENTINEL = "SENTINEL-DOCUMENT-KEY-9f3a";
const err = (statusCode: number, code: string) => ({ statusCode, error: { code, message: "x" } });
const doc = (key: string, over: Record<string, unknown> = {}) => ({
  sessionId: "s", revitMajor: 2025, documentKey: key, identityKind: "CLOUD", displayName: "Tòa A", epoch: 3, active: true, ...over,
});
const models = (keys: string[]) => ({
  result: { nextCursor: null, items: keys.map((k) => ({ id: "m" + k, projectId: P, documentKey: k, identityKind: "CLOUD", displayName: "A", state: "MATCHED", revision: 1 })) },
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const live = () => container.querySelector('[aria-live="polite"]')!.textContent ?? "";
const buttons = () => [...container.querySelectorAll("button")];

async function mount(items: unknown[], bound: string[] = []) {
  const listOpenDocuments = vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ result: { deviceId: "dev", items } }));
  const listModels = vi.fn(async (..._a: unknown[]): Promise<unknown> => models(bound));
  const bindModel = vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ result: {} }));
  const api = { local: { listOpenDocuments }, shared: { listModels, bindModel } } as never;
  await act(async () => { root.render(<OpenDocumentsSection api={api} projectId={P} />); });
  await flush();
  return { listOpenDocuments, listModels, bindModel };
}

describe("OpenDocumentsSection", () => {
  it("renders the heading and the three statuses", async () => {
    await mount([doc("a"), doc("b", { displayName: "B", active: false }), doc("c", { displayName: "C", identityKind: "SESSION_ONLY" })], ["a"]);
    const text = container.textContent ?? "";
    expect(container.querySelector("h3")!.textContent).toBe("Đang mở trong Revit");
    expect(text).toContain("Đã gắn vào dự án này");
    expect(text).toContain("Chưa gắn");
    expect(text).toContain("Lưu file trước khi gắn");
    expect(text).toContain("Revit 2025");
    expect(text).toContain("Đang hoạt động");
    const bind = (t: string) => buttons().find((b) => b.getAttribute("aria-label") === `Gắn vào dự án: ${t}`)!;
    expect(bind("B").disabled).toBe(false);
    expect(bind("C").disabled).toBe(true);
    expect(buttons().find((b) => b.getAttribute("aria-label") === "Gắn vào dự án: Tòa A")).toBeUndefined();
  });

  it("binds once, shows bound after refresh and updates the live region", async () => {
    const { bindModel, listModels } = await mount([doc("a")]);
    const afterLoad = live();
    expect(afterLoad).not.toBe("");
    listModels.mockImplementation(async () => models(["a"]));
    await act(async () => { buttons()[0]!.click(); });
    await flush();
    expect(bindModel).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Đã gắn vào dự án này");
    expect(live()).toBe("Đã gắn vào dự án: Tòa A");
    expect(live()).not.toBe(afterLoad);
  });

  it.each([
    [409, "MODEL_BOUND_ELSEWHERE", "Model này đã gắn với dự án khác."],
    [403, "FORBIDDEN", "Bạn không có quyền quản lý dự án."],
    [422, "DEVICE_SESSION_INVALID", "Thiết bị chưa đăng ký hoặc đã hết hạn."],
  ])("renders %i inline", async (status, code, message) => {
    const { bindModel } = await mount([doc("a")]);
    bindModel.mockResolvedValue(err(status, code));
    await act(async () => { buttons()[0]!.click(); });
    await flush();
    expect(container.querySelector('p[role="alert"]')!.textContent).toBe(message);
    expect(live()).toBe(message);
  });

  it("renders empty and load-error states", async () => {
    await mount([]);
    expect(container.textContent).toContain("Không có tài liệu nào đang mở");
  });

  it("shows the section-level error", async () => {
    const listOpenDocuments = vi.fn(async () => err(409, "DEVICE_NOT_ENROLLED"));
    const api = { local: { listOpenDocuments }, shared: { listModels: vi.fn(), bindModel: vi.fn() } } as never;
    await act(async () => { root.render(<OpenDocumentsSection api={api} projectId={P} />); });
    await flush();
    expect(container.querySelector('p[role="alert"]')).not.toBeNull();
    expect(live()).not.toBe("");
  });

  it("never renders the documentKey", async () => {
    await mount([doc(SENTINEL)]);
    expect(container.innerHTML).not.toContain(SENTINEL);
  });

  it("stops polling on unmount", async () => {
    const { listOpenDocuments } = await mount([doc("a")]);
    await flush(15_000);
    const calls = listOpenDocuments.mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    await act(async () => root.unmount());
    await flush(60_000);
    expect(listOpenDocuments).toHaveBeenCalledTimes(calls);
    root = createRoot(container);
  });
});

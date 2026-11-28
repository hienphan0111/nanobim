// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeResponse } from "@mach-bim/desktop-preload";
import type { BridgeMethod, BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { ErrorFrame } from "@mach-bim/bridge-core";
import type { OpenDocumentsApi } from "./open-documents-controller.js";
import { OpenDocumentsSection } from "./open-documents-section.js";

const P = "11111111-1111-4111-8111-111111111111";
const SENTINEL = "SENTINEL-DOCUMENT-KEY-9f3a";
type OpenDocument = BridgeResult<"local.listOpenDocuments">["items"][number];
const frame = { bridgeVersion: 1, requestId: P, rendererSessionId: P } as const;
const ok = <M extends BridgeMethod>(method: M, result: BridgeResult<M>, statusCode = 200): BridgeResponse<M> => ({
  ...frame, method, ok: true, statusCode, result,
});
const err = (statusCode: number, code: string, method = "shared.bindModel"): ErrorFrame => ({
  ...frame, method, ok: false, statusCode, error: { code, message: "x", correlationId: P, retryable: false },
});
const doc = (key: string, over: Partial<OpenDocument> = {}): OpenDocument => ({
  sessionId: P, revitMajor: 2025, documentKey: key, identityKind: "CLOUD", displayName: "Tòa A", epoch: 3, active: true, ...over,
});
const model = (key: string): BridgeResult<"shared.bindModel"> => ({
  id: P, projectId: P, documentKey: key, identityKind: "CLOUD", displayName: "A", state: "MATCHED", revision: 1,
});
const models = (keys: string[]) => ok("shared.listModels", { nextCursor: null, items: keys.map(model) });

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

async function mount(items: OpenDocument[], bound: string[] = []) {
  const listOpenDocuments = vi.fn<OpenDocumentsApi["local"]["listOpenDocuments"]>(async () => ok("local.listOpenDocuments", { deviceId: P, items }));
  const listModels = vi.fn<OpenDocumentsApi["shared"]["listModels"]>(async () => models(bound));
  const bindModel = vi.fn<OpenDocumentsApi["shared"]["bindModel"]>(async () => ok("shared.bindModel", model("a"), 201));
  const api = { local: { listOpenDocuments }, shared: { listModels, bindModel } } satisfies OpenDocumentsApi;
  await act(async () => { root.render(<OpenDocumentsSection api={api} projectId={P} deps={{ newIntentId: () => P }} />); });
  await flush();
  return { listOpenDocuments, listModels, bindModel };
}

describe("OpenDocumentsSection", () => {
  it("renders the heading and the three statuses", async () => {
    await mount([doc("a"), doc("b", { displayName: "B", active: false }), doc("c", { displayName: "C", identityKind: "SESSION_ONLY" })], ["a"]);
    const text = container.textContent ?? "";
    expect(container.querySelector("h2")!.textContent).toBe("Đang mở trong Revit");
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
    expect(container.querySelector('.note.red[role="alert"]')!.textContent).toBe(message);
    expect(live()).toBe(message);
  });

  it("renders the empty state", async () => {
    await mount([]);
    expect(container.textContent).toContain("Không có tài liệu nào đang mở");
  });

  it("shows the section-level error", async () => {
    const listOpenDocuments = vi.fn(async () => err(409, "DEVICE_NOT_ENROLLED", "local.listOpenDocuments"));
    const api = { local: { listOpenDocuments }, shared: { listModels: vi.fn(), bindModel: vi.fn() } } satisfies OpenDocumentsApi;
    await act(async () => { root.render(<OpenDocumentsSection api={api} projectId={P} />); });
    await flush();
    expect(container.querySelector('.note.red[role="alert"]')!.textContent).toBe("Máy này chưa được đăng ký. Đăng ký thiết bị trong Cài đặt.");
    expect(live()).toBe("Máy này chưa được đăng ký. Đăng ký thiết bị trong Cài đặt.");
  });

  it("announces recovery after a polling error", async () => {
    const { listOpenDocuments } = await mount([doc("a")]);
    listOpenDocuments.mockResolvedValueOnce(err(503, "AGENT_UNAVAILABLE", "local.listOpenDocuments"));
    await flush(15_000);
    expect(live()).toBe(container.querySelector('.note.red[role="alert"]')!.textContent);
    await flush(15_000);
    expect(container.querySelector('.note.red[role="alert"]')).toBeNull();
    expect(live()).toBe("Đã tải 1 tài liệu đang mở trong Revit.");
  });

  it("does not announce a bind when polling only reorders documents", async () => {
    const a = doc("a");
    const b = doc("b", { displayName: "B" });
    const { listOpenDocuments } = await mount([a, b], ["b"]);
    const afterLoad = live();
    listOpenDocuments.mockResolvedValue(ok("local.listOpenDocuments", { deviceId: P, items: [b, a] }));
    await flush(15_000);
    expect(live()).toBe(afterLoad);
  });

  it("announces a bind when another document with the same title is already bound", async () => {
    const { listModels } = await mount([doc("a"), doc("b")], ["a"]);
    listModels.mockResolvedValue(models(["a", "b"]));
    await act(async () => buttons()[0]!.click());
    expect(live()).toBe("Đã gắn vào dự án: Tòa A");
    expect(buttons()).toHaveLength(0);
  });

  it("disables binding until the request and bindings refresh finish", async () => {
    const { bindModel, listModels } = await mount([doc("a")]);
    let finishBind!: (value: BridgeResponse<"shared.bindModel">) => void;
    let finishRefresh!: (value: BridgeResponse<"shared.listModels">) => void;
    bindModel.mockReturnValueOnce(new Promise((resolve) => { finishBind = resolve; }));
    listModels.mockReturnValueOnce(new Promise((resolve) => { finishRefresh = resolve; }));
    await act(async () => buttons()[0]!.click());
    expect(buttons()[0]!.disabled).toBe(true);
    await act(async () => buttons()[0]!.click());
    expect(bindModel).toHaveBeenCalledTimes(1);
    await act(async () => finishBind(ok("shared.bindModel", model("a"), 201)));
    expect(buttons()[0]!.disabled).toBe(true);
    await act(async () => finishRefresh(models(["a"])));
    expect(container.textContent).toContain("Đã gắn vào dự án này");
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

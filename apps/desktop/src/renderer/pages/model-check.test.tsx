// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RevitContext } from "./revit-connection-controller.js";
import { CurrentProjectStore } from "../current-project.js";
import { PageOutlet, type PageProps } from "./registry.js";
import { FocusController, type FocusApi } from "./focus-controller.js";
import { joinModelOptions } from "./model-check.js";
import { SNAPSHOT_LAST_USED_KEY } from "./snapshot-last-used.js";

let emit: ((c: RevitContext[]) => void) | undefined;
vi.mock("./revit-connection.js", () => ({
  RevitConnectionSection: (p: { onContexts?: (c: RevitContext[]) => void }) => {
    emit = p.onContexts;
    return <p>revit-section</p>;
  },
  RevitConnectionSignedOut: () => <p>revit-signed-out</p>,
}));

const SESSION = "SESSION-SECRET-1";
const ctxA: RevitContext = { bindingId: "BIND-A", sessionId: SESSION, documentKey: "DOCKEY-A", epoch: 1, revitBuild: "25" };
const ctxB: RevitContext = { bindingId: "BIND-B", sessionId: SESSION, documentKey: "DOCKEY-B", epoch: 1, revitBuild: "25" };
const docs = [
  { sessionId: SESSION, documentKey: "DOCKEY-A", displayName: "A.rvt", active: true, revitMajor: 2025, identityKind: "CENTRAL", epoch: 1 },
  { sessionId: SESSION, documentKey: "DOCKEY-B", displayName: "B.rvt", active: false, revitMajor: 2025, identityKind: "CENTRAL", epoch: 1 },
];
const frame = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const viewpoint = {
  id: "vp1", imageRevisionId: "r1", imageSha256: "0123456789abcdef", capturedAt: "2026-11-06T00:00:00Z", sourceKind: "REVIT_CAPTURE",
  target: { context: ctxA, viewUniqueId: "v1", elementUniqueIds: [] },
};
const image = { viewpointId: "vp1", mediaType: "image/png", sha256: "0123456789abcdef", byteLength: 3, imageUrl: "app://mach-bim/__viewpoint-image/u1", expiresAt: "x" };
const focusFailure = (): Awaited<ReturnType<FocusApi["focusViewpoint"]>> => ({
  ...frame, method: "local.focusViewpoint", ok: false, statusCode: 422,
  error: { code: "FOCUS_FAILED", message: "x", correlationId: "c", retryable: false },
});
const page = (over: object = {}) => ({
  ...frame, method: "local.startSnapshot", ok: true, statusCode: 200,
  result: {
    snapshotId: "s1", state: "COMPLETE", epochStart: 1, epochEnd: 1, scopeHash: "hash", nextCursor: null,
    elements: [{ uniqueId: "uid-1", documentKey: "DOCKEY-A", linkInstancePath: [], parameters: [] }],
    coverage: { expected: 1, read: 1, failed: 0, unsupported: 0 }, ...over,
  },
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  emit = undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(opts: { authState?: string; withProject?: boolean; startSnapshot?: ReturnType<typeof vi.fn> } = {}) {
  const listOpenDocuments = vi.fn(async () => ({ ...frame, ok: true, statusCode: 200, result: { deviceId: "d", items: docs } }));
  const startSnapshot = opts.startSnapshot ?? vi.fn(async () => page());
  const getSnapshotPage = vi.fn(async () => page());
  const captureViewpoint = vi.fn(async () => ({ ...frame, method: "local.captureViewpoint", ok: true, statusCode: 200, result: viewpoint }));
  const getViewpointImage = vi.fn(async () => ({ ...frame, method: "local.getViewpointImage", ok: true, statusCode: 200, result: image }));
  const focusViewpoint = vi.fn<FocusApi["focusViewpoint"]>(async () => focusFailure());
  const project = new CurrentProjectStore();
  if (opts.withProject !== false) project.select({ projectId: "p1", code: "P", name: "P", timezone: "UTC" });
  const props = {
    api: { local: { localHandshake: vi.fn(), localContext: vi.fn(), listOpenDocuments, startSnapshot, getSnapshotPage, captureViewpoint, getViewpointImage, focusViewpoint } },
    events: {},
    bootstrap: { authState: opts.authState ?? "SIGNED_IN", userId: "u1", enabledMethods: ["local.localHandshake", "local.localContext"], agentState: "READY", agentBuildHash: null },
    project,
    preferences: {},
    deps: {
      clock: { setTimeout: () => 0, clearTimeout: () => undefined },
      visibility: { isVisible: () => true, subscribe: () => () => undefined },
      newIntentId: () => "intent",
      hashScope: () => "hash",
    },
  } as unknown as PageProps;
  return { props, project, listOpenDocuments, startSnapshot, captureViewpoint, getViewpointImage, focusViewpoint };
}
const render = (props: PageProps) => act(async () => root.render(<PageOutlet route="model-check" {...props} />));
const send = (c: RevitContext[]) => act(async () => emit?.(c));
const select = () => container.querySelector("select") as HTMLSelectElement;
const runButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Chạy snapshot" || b.textContent === "Đang đọc…") as HTMLButtonElement;
const change = (el: HTMLElement, value: string) =>
  act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
const captureButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Chụp view" || b.textContent === "Đang chụp…") as HTMLButtonElement;
const radio = (v: string) => container.querySelector(`input[type=radio][value=${v}]`) as HTMLInputElement;
const click = (el: HTMLElement) => act(async () => el.click());

describe("joinModelOptions", () => {
  it("joins on session and key and drops unmatched contexts", () => {
    const o = joinModelOptions([ctxA, ctxB], [docs[0]!]);
    expect(o.map((x) => x.label)).toEqual(["A.rvt (đang mở)"]);
  });
});

describe("ModelCheckPage", () => {
  it("mounts the capture section only when a model is picked, with the activeView", async () => {
    const t = setup();
    const withView = { ...docs[0]!, activeView: { uniqueId: "v1", name: "Level 1", viewType: "FloorPlan" } };
    t.listOpenDocuments.mockImplementation(async () => ({
      ...frame, ok: true, statusCode: 200, result: { deviceId: "d", items: [withView, docs[1]!] },
    }) as never);
    await render(t.props);
    await send([ctxA, ctxB]);
    expect(container.textContent).not.toContain("Chụp view");
    await change(select(), "0");
    expect(container.textContent).toContain("View đang mở: Level 1");
    await change(select(), "1");
    expect(container.textContent).toContain("Mở model này và một view trong Revit để chụp.");
  });

  it("clears a shown capture when the picked model changes", async () => {
    const t = setup();
    const withView = { ...docs[0]!, activeView: { uniqueId: "v1", name: "Level 1", viewType: "FloorPlan" } };
    t.listOpenDocuments.mockImplementation(async () => ({
      ...frame, ok: true, statusCode: 200, result: { deviceId: "d", items: [withView, docs[1]!] },
    }) as never);
    await render(t.props);
    await send([ctxA, ctxB]);
    await change(select(), "0");
    await click(captureButton());
    expect(container.querySelector("img")).not.toBeNull();
    await change(select(), "1");
    await change(select(), "0");
    expect(container.querySelector("img")).toBeNull();
  });

  it("drops a capture reply that lands after the picked model changed", async () => {
    const t = setup();
    const withView = { ...docs[0]!, activeView: { uniqueId: "v1", name: "Level 1", viewType: "FloorPlan" } };
    t.listOpenDocuments.mockImplementation(async () => ({
      ...frame, ok: true, statusCode: 200, result: { deviceId: "d", items: [withView, { ...docs[1]!, activeView: withView.activeView }] },
    }) as never);
    let release: (v: never) => void = () => undefined;
    t.captureViewpoint.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    await render(t.props);
    await send([ctxA, ctxB]);
    await change(select(), "0");
    await click(captureButton());
    expect(captureButton().textContent).toBe("Đang chụp…");
    await change(select(), "1");
    await act(async () => release({ ...frame, method: "local.captureViewpoint", ok: true, statusCode: 200, result: viewpoint } as never));
    expect(t.getViewpointImage).not.toHaveBeenCalled();
    expect(container.querySelector("img")).toBeNull();
    expect(captureButton().disabled).toBe(false);
  });

  it.each(["model", "project"] as const)("clears focus results and drops pending replies on a %s change", async (target) => {
    const t = setup();
    const focusSpy = vi.spyOn(FocusController.prototype, "focus");
    const resetSpy = vi.spyOn(FocusController.prototype, "reset");
    const activeView = { uniqueId: "v1", name: "Level 1", viewType: "FloorPlan" };
    t.listOpenDocuments.mockResolvedValue({
      ...frame, ok: true, statusCode: 200,
      result: { deviceId: "d", items: docs.map((doc) => ({ ...doc, activeView })) },
    });
    await render(t.props);
    await send([ctxA, ctxB]);
    await change(select(), "0");
    const changeTarget = () => {
      if (target === "model") return change(select(), select().value === "0" ? "1" : "0");
      return act(async () => t.project.select({
        projectId: t.project.getState()?.projectId === "p1" ? "p2" : "p1", code: "P", name: "P", timezone: "UTC",
      }));
    };
    const reopen = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Mở lại trong Revit")!;
    await click(captureButton());
    await click(reopen());
    const controller = focusSpy.mock.contexts[0];
    if (!(controller instanceof FocusController)) throw new Error("Expected the page focus controller");
    expect(controller.getState().kind).toBe("error");
    expect(container.textContent).toContain("View đã chụp không còn trong model hoặc không mở được.");
    resetSpy.mockClear();
    await changeTarget();
    expect(resetSpy).toHaveBeenCalled();
    expect(controller.getState().kind).toBe("idle");
    expect(container.textContent).not.toContain("View đã chụp không còn trong model hoặc không mở được.");

    let release: ((reply: Awaited<ReturnType<FocusApi["focusViewpoint"]>>) => void) | undefined;
    t.focusViewpoint.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await click(captureButton());
    await click(reopen());
    expect(controller.getState().kind).toBe("busy");
    await changeTarget();
    expect(controller.getState().kind).toBe("idle");
    expect(release).toBeDefined();
    await act(async () => release?.(focusFailure()));
    expect(controller.getState().kind).toBe("idle");
    expect(container.textContent).not.toContain("View đã chụp không còn trong model hoặc không mở được.");
  });

  it("registers the route", async () => {
    await render(setup().props);
    expect(container.textContent).not.toContain("Trang chưa");
    expect(container.textContent).toContain("revit-section");
  });

  it("asks to sign in", async () => {
    await render(setup({ authState: "SIGNED_OUT" }).props);
    expect(container.textContent).toContain("Đăng nhập để kiểm tra mô hình.");
  });

  it("asks for a project with a link", async () => {
    await render(setup({ withProject: false }).props);
    expect(container.textContent).toContain("Chọn một dự án trước.");
    expect(container.querySelector('a[href="#/project-management"]')).not.toBeNull();
  });

  it("lists joined models without leaking identifiers and calls once per change", async () => {
    const { props, listOpenDocuments } = setup();
    await render(props);
    await send([ctxA, ctxB]);
    await send([ctxA, ctxB]);
    expect(listOpenDocuments).toHaveBeenCalledTimes(1);
    expect([...select().options].map((o) => o.textContent)).toEqual(["", "A.rvt (đang mở)", "B.rvt"]);
    for (const secret of ["DOCKEY", "BIND-", SESSION]) expect(container.innerHTML).not.toContain(secret);
    await send([{ ...ctxA, epoch: 2 }, ctxB]);
    expect(listOpenDocuments).toHaveBeenCalledTimes(2);
  });

  it("shows the empty state with a Models link", async () => {
    await render(setup().props);
    await send([]);
    expect(container.textContent).toContain("Chưa có model nào");
    expect(container.querySelector('a[href="#/project"]')).not.toBeNull();
  });

  it("shows the unknown message when listing fails", async () => {
    const { props, listOpenDocuments } = setup();
    listOpenDocuments.mockRejectedValueOnce(new Error("x"));
    await render(props);
    await send([ctxA]);
    expect(container.textContent).toContain("Chưa có model nào");
    expect(container.textContent).toContain("Không thể kiểm tra kết nối Revit");
  });

  it("drops a listOpenDocuments reply that arrives after a newer set", async () => {
    const { props, listOpenDocuments } = setup();
    let release: (() => void) | undefined;
    listOpenDocuments.mockImplementationOnce(
      () => new Promise((r) => { release = () => r({ ...frame, ok: true, statusCode: 200, result: { deviceId: "d", items: docs } }); }),
    );
    await render(props);
    await send([ctxA, ctxB]);
    await send([ctxB]);
    await act(async () => release?.());
    expect([...select().options].map((o) => o.textContent)).toEqual(["", "B.rvt"]);
  });

  it("preselects a lone model only", async () => {
    await render(setup().props);
    await send([ctxB]);
    expect(select().selectedOptions[0]?.textContent).toBe("B.rvt");
    await send([ctxA, ctxB]);
    expect(select().selectedOptions[0]?.textContent).toBe("B.rvt");
  });

  it("clears the pick when its context disappears", async () => {
    await render(setup().props);
    await send([ctxA, ctxB]);
    await change(select(), "1");
    expect(select().selectedOptions[0]?.textContent).toBe("B.rvt");
    await send([ctxA]);
    expect(select().selectedOptions[0]?.textContent).toBe("A.rvt (đang mở)");
  });

  it("shows the not-active hint but keeps radios enabled", async () => {
    await render(setup().props);
    await send([ctxA, ctxB]);
    await change(select(), "1");
    expect(container.textContent).toContain("cần là cửa sổ đang hoạt động");
    expect(container.querySelector("fieldset")?.getAttribute("aria-describedby")).toBe("model-check-hint");
    expect(container.querySelector("legend")?.textContent).toBe("Phạm vi đọc");
    expect(radio("SELECTED_ELEMENTS").disabled).toBe(false);
    await click(radio("EXPLICIT_IDS"));
    expect(container.textContent).not.toContain("cần là cửa sổ đang hoạt động");
  });

  it("validates ids and fields inline", async () => {
    await render(setup().props);
    await send([ctxA]);
    expect(runButton().disabled).toBe(false);
    await click(radio("EXPLICIT_IDS"));
    expect(runButton().disabled).toBe(true);
    const ids = container.querySelector("#model-check-ids") as HTMLTextAreaElement;
    expect(ids.getAttribute("aria-describedby")).toBe("model-check-ids-error");
    expect(container.textContent).toContain("Nhập ít nhất 1 UniqueId.");
    await change(ids, "abc");
    expect(runButton().disabled).toBe(false);
    const fields = container.querySelector("#model-check-fields") as HTMLTextAreaElement;
    await change(fields, "bogus");
    expect(runButton().disabled).toBe(true);
    expect(container.textContent).toContain('Dòng 1: field không hợp lệ "bogus".');
    await change(fields, "builtin:ALL_MODEL_MARK");
    expect(runButton().disabled).toBe(false);
  });

  it("runs once while running and remembers values across remounts", async () => {
    const never = vi.fn(() => new Promise(() => undefined));
    const { props } = setup({ startSnapshot: never });
    await render(props);
    await send([ctxA]);
    await click(radio("ACTIVE_VIEW"));
    await click(runButton());
    expect(runButton().disabled).toBe(true);
    expect(runButton().textContent).toBe("Đang đọc…");
    await click(runButton());
    expect(never).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(SNAPSHOT_LAST_USED_KEY) ?? "{}").byUser.u1.kind).toBe("ACTIVE_VIEW");
    await act(async () => root.unmount());
    root = createRoot(container);
    await render(setup().props);
    expect(radio("ACTIVE_VIEW").checked).toBe(true);
    localStorage.clear();
  });

  it("falls back to defaults when localStorage throws and still runs", async () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("denied");
    });
    const { props, startSnapshot } = setup();
    await render(props);
    await send([ctxA]);
    expect((container.querySelector("#model-check-fields") as HTMLTextAreaElement).value).toContain("builtin:ALL_MODEL_MARK");
    await click(runButton());
    expect(startSnapshot).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Đã đọc đủ 1 phần tử.");
    vi.restoreAllMocks();
  });

  it("returns to idle on a project change during a run", async () => {
    let finish: ((v: unknown) => void) | undefined;
    const start = vi.fn(() => new Promise((r) => { finish = r; }));
    const { props, project } = setup({ startSnapshot: start });
    await render(props);
    await send([ctxA]);
    await click(runButton());
    expect(runButton().disabled).toBe(true);
    await act(async () => project.select({ projectId: "p2", code: "Q", name: "Q", timezone: "UTC" }));
    expect(runButton().textContent).toBe("Chạy snapshot");
    await act(async () => finish?.(page()));
    expect(container.querySelector("table")).toBeNull();
    expect(container.textContent).not.toContain("Đã đọc đủ");
  });
});

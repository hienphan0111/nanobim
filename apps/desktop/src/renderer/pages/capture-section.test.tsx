// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureController, type CaptureApi } from "./capture-controller";
import { FocusController, localFocusSend, type FocusApi } from "./focus-controller";
import { IssueFromCaptureController } from "./issue-from-capture-controller";
import { CaptureSection } from "./capture-section";
import { focusErrorMessage } from "./focus-messages";
import { captureErrorMessage } from "./capture-messages";
import type { RevitContext } from "./revit-connection-controller";

const P = "11111111-1111-4111-8111-111111111111";
const ctx: RevitContext = { bindingId: "00000000-0000-4000-8000-000000000001", sessionId: "00000000-0000-4000-8000-000000000002", documentKey: "k1", epoch: 3, revitBuild: "25.0" };
const VIEW = { uniqueId: "v1", name: "Level 1" };
const frameBase = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const SHA = "0123456789abcdef0123456789abcdef";
const vp = {
  id: "vp1", imageRevisionId: "r1", imageSha256: SHA, capturedAt: "2026-11-06T00:00:00Z", sourceKind: "REVIT_CAPTURE",
  target: { context: ctx, viewUniqueId: "v1", elementUniqueIds: ["a", "b", "c"] },
};
const applied = (selected: string[], warnings: string[]) =>
  ok("local.focusViewpoint", { operationId: "00000000-0000-4000-8000-000000000010", state: "APPLIED", actualContext: ctx, actualViewUniqueId: "v1", selectedUniqueIds: selected, warnings });
const img = { viewpointId: "vp1", mediaType: "image/png", sha256: SHA, byteLength: 3, imageUrl: "app://mach-bim/__viewpoint-image/u1", expiresAt: "x" };
const ok = (method: string, result: unknown) => ({ ...frameBase, method, ok: true, statusCode: 200, result }) as never;
const fail = (statusCode: number, code: string) =>
  ({ ...frameBase, method: "x", ok: false, statusCode, error: { code, message: "x", correlationId: "c", retryable: false } }) as never;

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

function setup(activeView: typeof VIEW | undefined = VIEW, noView = false) {
  const captureViewpoint = vi.fn<CaptureApi["captureViewpoint"]>(async () => ok("local.captureViewpoint", vp));
  const getViewpointImage = vi.fn<CaptureApi["getViewpointImage"]>(async () => ok("local.getViewpointImage", img));
  let n = 0;
  const controller = new CaptureController({
    api: { captureViewpoint, getViewpointImage },
    newIntentId: () => `i${++n}`,
    hashScope: () => "hash",
  });
  const focusViewpoint = vi.fn<FocusApi["focusViewpoint"]>(async () =>
    applied(["a", "b"], ["ELEMENTS_NOT_FOUND"]),
  );
  let f = 0;
  const focusController = new FocusController({ send: localFocusSend({ focusViewpoint }), newIntentId: () => `f${++f}` });
  const issueController = new IssueFromCaptureController({ assets: { uploadViewpointImage: vi.fn() }, shared: { finalizeUpload: vi.fn(), createViewpoint: vi.fn(), createIssue: vi.fn() } });
  const render = (view = noView ? undefined : activeView, context = ctx) =>
    act(async () =>
      root.render(<CaptureSection controller={controller} focusController={focusController} projectId={P} timezone="Asia/Ho_Chi_Minh" context={context} activeView={view} issueController={issueController} issueApi={{ shared: { createIssue: vi.fn() } }} userId={null} />),
    );
  return { controller, focusController, focusViewpoint, captureViewpoint, getViewpointImage, render };
}
const button = () => container.querySelector("button") as HTMLButtonElement;
const live = () => container.querySelector("[aria-live=polite]") as HTMLElement;
const click = (el: HTMLElement) => act(async () => el.click());

describe("CaptureSection", () => {
  it("shows the hint and disables the button without an activeView", async () => {
    const s = setup(undefined, true);
    await s.render();
    expect(container.textContent).toContain("Mở model này và một view trong Revit để chụp.");
    expect(button().disabled).toBe(true);
    expect(button().textContent).toBe("Chụp view");
  });

  it("shows the open view name and a labelled, checked checkbox", async () => {
    const s = setup();
    await s.render();
    expect(container.textContent).toContain("View đang mở: Level 1");
    const box = container.querySelector("input[type=checkbox]") as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.labels?.[0]?.textContent).toBe("Kèm phần tử đang chọn");
  });

  it.each([true, false])("sends the controller request (includeSelection=%s)", async (includeSelection) => {
    const s = setup();
    await s.render();
    if (!includeSelection) await click(container.querySelector("input[type=checkbox]") as HTMLElement);
    await click(button());
    const [req] = s.captureViewpoint.mock.calls[0]!;
    expect(req.body.scope).toEqual({
      kind: includeSelection ? "SELECTED_ELEMENTS" : "ACTIVE_VIEW", elementRefs: [], includeLinks: false, scopeHash: "hash",
    });
    expect(req.body.viewUniqueId).toBe("v1");
  });

  it("renders the image, metadata and not-saved line", async () => {
    const s = setup();
    await s.render();
    await click(button());
    const im = container.querySelector("img") as HTMLImageElement;
    expect(im.getAttribute("src")).toBe(img.imageUrl);
    expect(im.alt).toBe("Ảnh chụp view Level 1");
    expect(container.textContent).toContain("2026-11-06 07:00:00");
    expect(container.textContent).toContain("Level 1");
    expect(container.textContent).toContain("3");
    const hash = container.querySelector(`[title="${SHA}"]`) as HTMLElement;
    expect(hash.textContent).toBe(SHA.slice(0, 12));
    expect(container.textContent).toContain("Chưa lưu lên máy chủ.");
  });

  it("shows the busy label and sends one request on a double click", async () => {
    const s = setup();
    let release: (v: never) => void = () => undefined;
    s.captureViewpoint.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    await s.render();
    await act(async () => { button().click(); button().click(); });
    expect(button().textContent).toBe("Đang chụp…");
    expect(button().disabled).toBe(true);
    expect(s.captureViewpoint).toHaveBeenCalledTimes(1);
    await act(async () => release(ok("local.captureViewpoint", vp)));
  });

  it.each([
    [409, "SNAPSHOT_STALE", "SNAPSHOT_STALE"],
    [409, "CONTEXT_MISMATCH", "CONTEXT_MISMATCH"],
    [504, "DEADLINE_EXCEEDED", "DEADLINE_EXCEEDED"],
    [422, "CAPTURE_FAILED", "CAPTURE_FAILED"],
    [400, "ZZ", "INVALID"],
    [500, "ZZ", "UNKNOWN"],
  ] as const)("renders the message for %s %s once", async (status, code, kind) => {
    const s = setup();
    s.captureViewpoint.mockResolvedValueOnce(fail(status, code));
    await s.render();
    await click(button());
    expect(container.textContent?.split(captureErrorMessage(kind)).length).toBe(2);
    expect(live().textContent).toBe(captureErrorMessage(kind));
    expect(container.querySelector("img")).toBeNull();
  });

  it("drops a late reply and clears the result after reset", async () => {
    const s = setup();
    let release: (v: never) => void = () => undefined;
    s.captureViewpoint.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    await s.render();
    await click(button());
    await act(async () => s.controller.reset());
    await act(async () => release(ok("local.captureViewpoint", vp)));
    expect(container.querySelector("img")).toBeNull();
    expect(s.getViewpointImage).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
  });

  it("clears a shown result on reset", async () => {
    const s = setup();
    await s.render();
    await click(button());
    await act(async () => s.controller.reset());
    expect(container.querySelector("img")).toBeNull();
    expect(live().textContent).toBe("");
  });

  it("announces once per finished capture and not on re-render", async () => {
    const s = setup();
    await s.render();
    const seen: string[] = [];
    const obs = new MutationObserver(() => seen.push(live().textContent ?? ""));
    obs.observe(live(), { childList: true, characterData: true, subtree: true });
    await click(button());
    await s.render();
    await s.render({ ...VIEW });
    await act(async () => undefined);
    obs.disconnect();
    expect(seen).toEqual(["Đã chụp view Level 1."]);
  });

  it("shows the expired message when the image fails to load", async () => {
    const s = setup();
    await s.render();
    await click(button());
    await act(async () => { container.querySelector("img")!.dispatchEvent(new Event("error")); });
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("Ảnh chụp đã hết hạn. Chụp lại.");
  });

  describe("reopen in Revit", () => {
    const reopen = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Mở lại trong Revit" || b.textContent === "Đang mở…") as HTMLButtonElement | undefined;

    it("is hidden until a capture is shown", async () => {
      const s = setup();
      await s.render();
      expect(reopen()).toBeUndefined();
      await click(button());
      expect(reopen()).toBeDefined();
      await act(async () => s.controller.reset());
      expect(reopen()).toBeUndefined();
    });

    it("sends one request with the current context and shows success then warnings once", async () => {
      const s = setup();
      let release: (v: never) => void = () => undefined;
      s.focusViewpoint.mockImplementationOnce(() => new Promise((r) => { release = r; }));
      await s.render();
      await click(button());
      const currentContext = { ...ctx, epoch: ctx.epoch + 1 };
      await s.render({ uniqueId: "v2", name: "Level 2" }, currentContext);
      const seen: string[] = [];
      const obs = new MutationObserver(() => seen.push(live().textContent ?? ""));
      obs.observe(live(), { childList: true, characterData: true, subtree: true });
      await act(async () => { reopen()!.click(); reopen()!.click(); });
      expect(reopen()!.textContent).toBe("Đang mở…");
      expect(reopen()!.disabled).toBe(true);
      expect(s.focusViewpoint).toHaveBeenCalledTimes(1);
      expect(s.focusViewpoint.mock.calls[0]![0].path).toEqual({ projectId: P });
      expect(s.focusViewpoint.mock.calls[0]![0].body).toEqual({ viewpointId: "vp1", expectedContext: currentContext });
      expect(s.focusViewpoint.mock.calls[0]![0].body.expectedContext).toBe(currentContext);
      await act(async () => release(applied(["a", "b"], ["MODEL_CHANGED_SINCE_CAPTURE", "ELEMENTS_NOT_FOUND", "CAMERA_NOT_RESTORED"])));
      await s.render();
      await s.render({ ...VIEW });
      obs.disconnect();
      expect([...live().querySelectorAll("p")].map((p) => p.textContent)).toEqual([
        "Đã mở view Level 1 trong Revit, chọn 2 phần tử.",
        "Model đã thay đổi từ lúc chụp; kiểm tra lại vị trí.",
        "Một số phần tử đã chụp không còn trong model.",
        "Chưa khôi phục được góc nhìn 3D; đã mở đúng view.",
      ]);
      expect(seen).toHaveLength(1);
      expect(container.querySelectorAll("[aria-live]").length).toBe(1);
      expect(reopen()!.disabled).toBe(false);
    });

    it.each([
      ["CONTEXT_MISMATCH", 409], ["SNAPSHOT_STALE", 409], ["FOCUS_FAILED", 422], ["NOT_FOUND", 404],
      ["REVIT_BUSY", 409], ["DEADLINE_EXCEEDED", 504], ["CAPABILITY_NOT_ENABLED", 403],
      ["SCOPE_UNSUPPORTED", 422], ["LOCAL_HANDSHAKE_REQUIRED", 409], ["DEVICE_NOT_ENROLLED", 403],
      ["AGENT_UNAVAILABLE", 503], ["INVALID", 400], ["SIGNED_OUT", 401], ["UNKNOWN_CODE", 500],
    ] as const)("shows the message for %s", async (code, status) => {
      const s = setup();
      s.focusViewpoint.mockResolvedValueOnce(fail(status, code));
      await s.render();
      await click(button());
      await click(reopen()!);
      expect(live().textContent).toBe(focusErrorMessage(code));
    });

    it("drops a pending focus reply when a new capture starts", async () => {
      const s = setup();
      let release: (v: never) => void = () => undefined;
      s.focusViewpoint.mockImplementationOnce(() => new Promise((r) => { release = r; }));
      await s.render();
      await click(button());
      await act(async () => { reopen()!.click(); });
      let releaseCapture: (v: never) => void = () => undefined;
      s.captureViewpoint.mockImplementationOnce(() => new Promise((r) => { releaseCapture = r; }));
      await click(button());
      expect(s.focusController.getState().kind).toBe("idle");
      expect(live().textContent).toBe("");
      await act(async () => release(applied([], [])));
      expect(s.focusController.getState().kind).toBe("idle");
      expect(live().textContent).toBe("");
      await act(async () => releaseCapture(ok("local.captureViewpoint", vp)));
      expect(live().textContent).toBe("Đã chụp view Level 1.");
      await click(reopen()!);
      expect(live().textContent).toContain("Đã mở view");
      await click(button());
      expect(live().textContent).toBe("Đã chụp view Level 1.");
      expect(s.focusController.getState().kind).toBe("idle");
    });
  });
});

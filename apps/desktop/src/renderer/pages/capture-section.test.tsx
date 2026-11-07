// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureController, type CaptureApi } from "./capture-controller";
import { CaptureSection } from "./capture-section";
import { captureErrorMessage } from "./capture-messages";
import type { RevitContext } from "./revit-connection-controller";

const P = "11111111-1111-4111-8111-111111111111";
const ctx: RevitContext = { bindingId: "b1", sessionId: "s1", documentKey: "k1", epoch: 3, revitBuild: "25.0" };
const VIEW = { uniqueId: "v1", name: "Level 1" };
const frameBase = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const SHA = "0123456789abcdef0123456789abcdef";
const vp = {
  id: "vp1", imageRevisionId: "r1", imageSha256: SHA, capturedAt: "2026-11-06T00:00:00Z", sourceKind: "REVIT_CAPTURE",
  target: { context: ctx, viewUniqueId: "v1", elementUniqueIds: ["a", "b", "c"] },
};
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
  const render = (view = noView ? undefined : activeView) =>
    act(async () =>
      root.render(<CaptureSection controller={controller} projectId={P} timezone="Asia/Ho_Chi_Minh" context={ctx} activeView={view} />),
    );
  return { controller, captureViewpoint, getViewpointImage, render };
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
});

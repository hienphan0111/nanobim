// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureController, type CaptureApi } from "./capture-controller";
import { FocusController, localFocusSend } from "./focus-controller";
import { CaptureSection } from "./capture-section";
import { IssueFromCaptureController, type IssueFromCaptureApi } from "./issue-from-capture-controller";
import { pendingIssueOpen } from "./pending-issue-open";
import type { RevitContext } from "./revit-connection-controller";

const P = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const ctx: RevitContext = { bindingId: "b1", sessionId: "s1", documentKey: "k1", epoch: 3, revitBuild: "25.0" };
const VIEW = { uniqueId: "v1", name: "Level 1" };
const SHA = "0123456789abcdef0123456789abcdef";
const vp = {
  id: "vp1", imageRevisionId: "r1", imageSha256: SHA, capturedAt: "2026-11-06T00:00:00Z", sourceKind: "REVIT_CAPTURE",
  target: { context: ctx, viewUniqueId: "v1", elementUniqueIds: ["a"] },
};
const img = { viewpointId: "vp1", mediaType: "image/png", sha256: SHA, byteLength: 3, imageUrl: "app://mach-bim/__viewpoint-image/u1", expiresAt: "x" };
const ok = (result: unknown) => ({ ok: true, statusCode: 200, result }) as never;
const fail = (statusCode: number, code: string) => ({ ok: false, statusCode, error: { code } }) as never;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  window.location.hash = "";
  pendingIssueOpen.take();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function setup() {
  const captureViewpoint = vi.fn<CaptureApi["captureViewpoint"]>(async () => ok(vp));
  const getViewpointImage = vi.fn<CaptureApi["getViewpointImage"]>(async () => ok(img));
  let n = 0;
  const controller = new CaptureController({ api: { captureViewpoint, getViewpointImage }, newIntentId: () => `i${++n}`, hashScope: () => "hash" });
  const focusController = new FocusController({ send: localFocusSend({ focusViewpoint: vi.fn() }), newIntentId: () => "f" });
  const upload = vi.fn<IssueFromCaptureApi["assets"]["uploadViewpointImage"]>(async () => ok({ uploadId: "u1", sha256: "s", sizeBytes: 5 }));
  const finalize = vi.fn<IssueFromCaptureApi["shared"]["finalizeUpload"]>(async () => ok({ sourceRevisionId: "rev1" }));
  const createViewpoint = vi.fn<IssueFromCaptureApi["shared"]["createViewpoint"]>(async () => ok({ id: "svp1" }));
  const createIssue = vi.fn<IssueFromCaptureApi["shared"]["createIssue"]>(async () => ok({ id: "iss1", title: "Tiêu đề" }));
  let k = 0;
  const issueController = new IssueFromCaptureController(
    { assets: { uploadViewpointImage: upload }, shared: { finalizeUpload: finalize, createViewpoint, createIssue } },
    () => `n${++k}`,
  );
  const render = () =>
    act(async () =>
      root.render(
        <CaptureSection
          controller={controller} focusController={focusController} projectId={P} timezone="UTC" context={ctx}
          activeView={VIEW} issueController={issueController} issueApi={{ shared: { createIssue: vi.fn() } }}
          userId={USER} modelName="Tòa A"
        />,
      ),
    );
  return { controller, captureViewpoint, issueController, upload, finalize, createViewpoint, createIssue, render };
}

const btn = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label);
const click = (el: HTMLElement | undefined) => act(async () => el!.click());
const live = () => container.querySelector("[role=status][aria-live=polite]") as HTMLElement;
async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function openForm(s: ReturnType<typeof setup>) {
  await s.render();
  await click(btn("Chụp view"));
  await click(btn("Tạo issue từ ảnh này"));
}
async function fillAndSubmit() {
  const title = container.querySelector("form input") as HTMLInputElement;
  await typeInto(title, "Tiêu đề");
  await click(btn("Tạo"));
}

describe("CaptureSection issue from capture", () => {
  it("shows the button only in the done state", async () => {
    const s = setup();
    await s.render();
    expect(btn("Tạo issue từ ảnh này")).toBeUndefined();
    await click(btn("Chụp view"));
    expect(btn("Tạo issue từ ảnh này")).toBeDefined();
  });

  it("is absent in the error state", async () => {
    const s = setup();
    await s.render();
    s.captureViewpoint.mockResolvedValueOnce(fail(500, "CAPTURE_FAILED"));
    await click(btn("Chụp view"));
    expect(s.controller.getState().kind).toBe("error");
    expect(btn("Tạo issue từ ảnh này")).toBeUndefined();
  });

  it("shows the thumbnail, source line and focuses the title", async () => {
    const s = setup();
    await openForm(s);
    const thumb = container.querySelector('img[alt="Ảnh chụp sẽ đính kèm issue"]') as HTMLImageElement;
    expect(thumb.getAttribute("src")).toBe(img.imageUrl);
    expect(container.textContent).toContain("Nguồn: model Tòa A, view Level 1");
    expect(document.activeElement).toBe(container.querySelector("form input"));
  });

  it("runs the steps in order, announces each once, then opens the issue", async () => {
    const s = setup();
    const texts: string[] = [];
    const seen = () => { const t = live().textContent ?? ""; if (texts.at(-1) !== t) texts.push(t); };
    const resolvers: Array<() => void> = [];
    s.upload.mockImplementationOnce(() => new Promise((r) => resolvers.push(() => r(ok({ uploadId: "u1", sha256: "s", sizeBytes: 5 })))));
    s.finalize.mockImplementationOnce(() => new Promise((r) => resolvers.push(() => r(ok({ sourceRevisionId: "rev1" })))));
    s.createViewpoint.mockImplementationOnce(() => new Promise((r) => resolvers.push(() => r(ok({ id: "svp1" })))));
    s.createIssue.mockImplementationOnce(() => new Promise((r) => resolvers.push(() => r(ok({ id: "iss1", title: "Tiêu đề" })))));
    await openForm(s);
    seen();
    await fillAndSubmit(); seen();
    expect((btn("Hủy") as HTMLButtonElement).disabled).toBe(true);
    const during: string[] = [];
    for (let i = 0; i < 4; i++) { during.push(live().textContent ?? ""); await act(async () => resolvers[i]!()); seen(); }
    // upload, finalize, createViewpoint, createIssue
    expect(during).toEqual(["Đang tải ảnh lên…", "Đang tải ảnh lên…", "Đang lưu viewpoint…", "Đang tạo issue…"]);
    expect(texts.slice(-4)).toEqual(["Đang tải ảnh lên…", "Đang lưu viewpoint…", "Đang tạo issue…", "Đã tạo issue Tiêu đề."]);
  });

  it("opens the created issue through #/issues", async () => {
    const s = setup();
    await openForm(s);
    await fillAndSubmit();
    expect(live().textContent).toBe("Đã tạo issue Tiêu đề.");
    const link = [...container.querySelectorAll("a")].find((a) => a.textContent === "Mở issue")!;
    await click(link);
    expect(window.location.hash).toBe("#/issues");
    expect(pendingIssueOpen.take()).toBe("iss1");
  });

  it("shows the error with Thử lại, which retries", async () => {
    const s = setup();
    s.finalize.mockResolvedValueOnce(fail(503, "UNAVAILABLE"));
    await openForm(s);
    await fillAndSubmit();
    expect(live().textContent).toBe("Không tạo được issue.");
    await click(btn("Thử lại"));
    expect(s.finalize).toHaveBeenCalledTimes(2);
    expect(s.createIssue).toHaveBeenCalledTimes(1);
  });

  it("has no retry button without canRetry", async () => {
    const s = setup();
    s.upload.mockResolvedValueOnce(fail(404, "NOT_FOUND"));
    await openForm(s);
    await fillAndSubmit();
    expect(live().textContent).toBe("Ảnh chụp đã hết hạn. Chụp lại.");
    expect(btn("Thử lại")).toBeUndefined();
  });

  it("closes the form and resets on cancel and on a new capture", async () => {
    const s = setup();
    await openForm(s);
    await click(btn("Hủy"));
    expect(container.querySelector("form")).toBeNull();
    await click(btn("Tạo issue từ ảnh này"));
    expect(container.querySelector("form")).not.toBeNull();
    s.upload.mockResolvedValueOnce(fail(404, "NOT_FOUND"));
    await fillAndSubmit();
    expect(s.issueController.getState().kind).toBe("failed");
    await click(btn("Chụp view"));
    expect(container.querySelector("form")).toBeNull();
    expect(s.issueController.getState().kind).toBe("idle");
  });
});

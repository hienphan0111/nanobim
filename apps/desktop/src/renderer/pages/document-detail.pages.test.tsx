// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentDetailPanel } from "./document-detail.js";
import { documentDetailMessages } from "./document-detail-messages.js";

const pm = documentDetailMessages.pages;
const P = "p1";
const doc = (over: Record<string, unknown> = {}) => ({
  id: "d1", projectId: P, code: "A-01", name: "n", kind: "DRAWING", sourceRevisionId: "r1", currentRevisionId: "r1",
  calcRunId: null, ownerId: "o", revision: 1, state: "READY", ...over,
});
const ok = (result: unknown, etag?: string) => ({ ok: true, statusCode: 200, result, ...(etag ? { etag } : {}) });
const fail = (statusCode: number, code: string) => ({ ok: false, statusCode, error: { code, message: `SERVER-TEXT ${code}`, retryable: false } });
const manifest = (rev: string, pages: unknown[]) => ok({ documentRevisionId: rev, pages });
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ pageIndex: i + 1, width: 595.5, height: 842, rotation: 90, state: "READY" }));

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

const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const render = (api: unknown, documentId = "d1") =>
  act(async () => root.render(<DocumentDetailPanel api={api as never} projectId={P} documentId={documentId} onClose={() => undefined} />));

describe("document detail pages section", () => {
  it("renders a captioned table with formatted rows and raw unknown state", async () => {
    const pages = [
      { pageIndex: 1, width: 595.5, height: 842, rotation: 90, state: "READY" },
      { pageIndex: 2, width: 10, height: 20, rotation: 0, state: "NOT_EVALUATED" },
      { pageIndex: 3, width: 10, height: 20, rotation: 180, state: "FAILED" },
      { pageIndex: 4, width: 10, height: 20, rotation: 270, state: "WEIRD" },
    ];
    const getDocumentPages = vi.fn().mockResolvedValue(manifest("r1", pages));
    await render({ shared: { getDocument: vi.fn().mockResolvedValue(ok(doc())), getDocumentPages } });
    await settle();
    expect(getDocumentPages).toHaveBeenCalledOnce();
    expect(getDocumentPages).toHaveBeenCalledWith({ path: { projectId: P, revisionId: "r1" } });
    expect(container.querySelector("table caption")?.textContent).toBe(pm.caption);
    expect(container.querySelectorAll("th[scope=col]").length).toBe(4);
    const rows = [...container.querySelectorAll("tbody tr")].map((r) => r.textContent);
    expect(rows[0]).toContain("595,5 × 842 pt");
    expect(rows[0]).toContain("90°");
    expect(rows[0]).toContain("sẵn sàng");
    expect(rows[1]).toContain("chưa đánh giá");
    expect(rows[2]).toContain("lỗi");
    expect(rows[3]).toContain("WEIRD");
  });

  it("does not request for a non-READY document", async () => {
    const getDocumentPages = vi.fn();
    await render({ shared: { getDocument: vi.fn().mockResolvedValue(ok(doc({ state: "PROCESSING" }))), getDocumentPages } });
    await settle();
    expect(getDocumentPages).not.toHaveBeenCalled();
    expect(container.textContent).toContain(pm.notReady);
  });

  it("pages 450 rows by 200", async () => {
    await render({ shared: { getDocument: vi.fn().mockResolvedValue(ok(doc())), getDocumentPages: vi.fn().mockResolvedValue(manifest("r1", many(450))) } });
    await settle();
    const rows = () => container.querySelectorAll("tbody tr").length;
    expect(rows()).toBe(200);
    expect(container.textContent).toContain("450");
    await act(async () => button(pm.showMore)!.click());
    expect(rows()).toBe(400);
    await act(async () => button(pm.showMore)!.click());
    expect(rows()).toBe(450);
    expect(button(pm.showMore)).toBeUndefined();
  });

  it("shows empty, 409, 404 messages without server text", async () => {
    for (const [reply, text] of [
      [manifest("r1", []), pm.empty],
      [fail(409, "SOURCE_NOT_READY"), pm.notReady],
      [fail(404, "NOT_FOUND"), pm.notFound],
    ] as const) {
      await act(async () => root.unmount());
      root = createRoot(container);
      await render({ shared: { getDocument: vi.fn().mockResolvedValue(ok(doc())), getDocumentPages: vi.fn().mockResolvedValue(reply) } });
      await settle();
      expect(container.textContent).toContain(text);
      expect(container.textContent).not.toContain("SERVER-TEXT");
    }
  });

  it("retries a retryable error with the reload button", async () => {
    const getDocumentPages = vi.fn().mockResolvedValueOnce(fail(503, "UNAVAILABLE")).mockResolvedValueOnce(manifest("r1", many(2)));
    await render({ shared: { getDocument: vi.fn().mockResolvedValue(ok(doc())), getDocumentPages } });
    await settle();
    expect(container.textContent).toContain(pm.retryable);
    expect(container.textContent).not.toContain("SERVER-TEXT");
    await act(async () => button(pm.reload)!.click());
    await settle();
    expect(getDocumentPages).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll("tbody tr").length).toBe(2);
  });

  it("reloads on another document and drops a delayed reply of the previous one", async () => {
    let resolveOld!: (v: unknown) => void;
    const getDocumentPages = vi.fn()
      .mockReturnValueOnce(new Promise((r) => { resolveOld = r; }))
      .mockResolvedValueOnce(manifest("r2", many(3)));
    const getDocument = vi.fn()
      .mockResolvedValueOnce(ok(doc()))
      .mockResolvedValueOnce(ok(doc({ id: "d2", currentRevisionId: "r2", sourceRevisionId: "r2" })));
    const api = { shared: { getDocument, getDocumentPages } };
    await render(api, "d1");
    await settle();
    await render(api, "d2");
    await settle();
    expect(getDocumentPages).toHaveBeenLastCalledWith({ path: { projectId: P, revisionId: "r2" } });
    await act(async () => resolveOld(manifest("r1", many(7))));
    await settle();
    expect(container.querySelectorAll("tbody tr").length).toBe(3);
  });

  it("reloads for the new currentRevisionId after onRevised and drops the old revision's late reply", async () => {
    const rm = documentDetailMessages.revision;
    let resolveOld!: (v: unknown) => void;
    const getDocumentPages = vi.fn()
      .mockReturnValueOnce(new Promise((r) => { resolveOld = r; }))
      .mockResolvedValueOnce(manifest("r2", many(3)));
    const getDocument = vi.fn()
      .mockResolvedValueOnce(ok(doc(), 'W/"e1"'))
      .mockResolvedValue(ok(doc({ currentRevisionId: "r2", revision: 2 }), 'W/"e2"'));
    const onRevised = vi.fn();
    const api = {
      assets: {
        pick: vi.fn().mockResolvedValue(ok({ cancelled: false, file: { handleId: "h1", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 3 } })),
        upload: vi.fn().mockResolvedValue(ok({ uploadId: "u1", sha256: "abc", sizeBytes: 3 })),
      },
      shared: {
        getDocument, getDocumentPages, getJob: vi.fn(),
        finalizeUpload: vi.fn().mockResolvedValue(ok({ assetId: "a1", sourceRevisionId: "s1", sha256: "abc", state: "READY", jobId: "j1" })),
        createDocumentRevision: vi.fn().mockResolvedValue(ok({ id: "r2" })),
      },
    };
    await act(async () => root.render(<DocumentDetailPanel api={api as never} projectId={P} documentId="d1" canRevise onRevised={onRevised} onClose={() => undefined} />));
    await settle();
    await act(async () => button(rm.open)!.click());
    const label = [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(rm.fieldLabel))!.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(label, "B");
      label.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => container.querySelector("form[aria-label]")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await settle();
    expect(onRevised).toHaveBeenCalledOnce();
    expect(getDocumentPages).toHaveBeenCalledTimes(2);
    expect(getDocumentPages).toHaveBeenLastCalledWith({ path: { projectId: P, revisionId: "r2" } });
    await act(async () => resolveOld(manifest("r1", many(7))));
    await settle();
    expect(container.querySelectorAll("tbody tr").length).toBe(3);
  });
});

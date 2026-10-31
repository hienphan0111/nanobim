// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentDetailPanel } from "./document-detail.js";
import { documentDetailMessages } from "./document-detail-messages.js";

const m = documentDetailMessages.revision;
const P = "p1";
const doc = {
  id: "d1", projectId: P, code: "A-01", name: "n", kind: "DRAWING", sourceRevisionId: "r", currentRevisionId: "r",
  calcRunId: null, ownerId: "owner-1", revision: 1, state: "READY",
};
const file = { handleId: "h1", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 3 };
const asset = { assetId: "a1", sourceRevisionId: "s1", sha256: "abc", state: "READY", jobId: "j1" };
const ok = (result: unknown, statusCode = 200, etag?: string) => ({ ok: true, statusCode, result, ...(etag ? { etag } : {}) });
const fail = (statusCode: number, code: string) => ({ ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false } });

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

const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
const input = (label: string) => [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
const type = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const submit = () => act(async () => container.querySelector("form[aria-label]")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

async function mount(over: { scanState?: string; getDocument?: ReturnType<typeof vi.fn>; create?: ReturnType<typeof vi.fn>; blocked?: boolean } = {}) {
  const api = {
    assets: {
      pick: vi.fn().mockResolvedValue(ok({ cancelled: false, file })),
      upload: vi.fn().mockResolvedValue(ok({ uploadId: "u1", sha256: "abc", sizeBytes: 3 })),
    },
    shared: {
      getDocument: over.getDocument ?? vi.fn().mockResolvedValue(ok(doc, 200, 'W/"e1"')),
      finalizeUpload: vi.fn().mockResolvedValue(ok(over.scanState ? { ...asset, assetId: "00000000-0000-4000-8000-000000000003", sourceRevisionId: "00000000-0000-4000-8000-000000000002", jobId: "00000000-0000-4000-8000-000000000001", state: "PROCESSING" } : asset, 202)),
      getJob: vi.fn().mockResolvedValue(ok({ jobId: "00000000-0000-4000-8000-000000000001", state: over.scanState ?? "RUNNING", progress: 0, correlationId: "00000000-0000-4000-8000-000000000009", error: { code: "X", message: "server secret text", correlationId: "00000000-0000-4000-8000-000000000009", retryable: false } })),
      createDocumentRevision: over.create ?? vi.fn().mockResolvedValue(ok({ id: "rev2" }, 201)),
    },
  };
  await act(async () => root.render(
    <DocumentDetailPanel
      api={api as never} projectId={P} documentId="d1" canRevise
      offlineDecision={over.blocked ? (() => ({ allowed: false })) as never : undefined} onClose={() => undefined}
    />,
  ));
  await settle();
  return api;
}

describe("document detail new revision form", () => {
  it("exposes labelled inputs and a polite status region", async () => {
    await mount();
    await act(async () => button(m.open).click());
    const form = container.querySelector(`form[aria-label="${m.title}"]`)!;
    expect(input(m.fieldLabel)).not.toBeNull();
    expect(input(m.fieldDate).type).toBe("date");
    expect(form.querySelector("[role=status][aria-live=polite]")).not.toBeNull();
  });

  it("is hidden unless canRevise and disabled without an ETag or while offline", async () => {
    await mount({ getDocument: vi.fn().mockResolvedValue(ok(doc)) });
    expect(button(m.open).disabled).toBe(true);
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount({ blocked: true });
    expect(button(m.open).disabled).toBe(true);
  });

  it("reloads the document after a stale 409, keeps the label and reuses the upload", async () => {
    const getDocument = vi.fn()
      .mockResolvedValueOnce(ok(doc, 200, 'W/"e1"'))
      .mockResolvedValue(ok({ ...doc, revision: 2 }, 200, 'W/"e2"'));
    const create = vi.fn().mockResolvedValueOnce(fail(409, "PRECONDITION_FAILED_STALE")).mockResolvedValue(ok({ id: "rev2" }, 201));
    const api = await mount({ getDocument, create });
    await act(async () => button(m.open).click());
    await type(input(m.fieldLabel), "B");
    await submit();
    await settle();
    expect(getDocument).toHaveBeenCalledTimes(2);
    expect(input(m.fieldLabel).value).toBe("B");
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(container.querySelector("dl")!.textContent).toContain("2");
    await submit();
    await settle();
    expect(api.assets.upload).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].header).toEqual({ "If-Match": 'W/"e1"' });
    expect(create.mock.calls[1]![0].header).toEqual({ "If-Match": 'W/"e2"' });
  });

  it("shows a label conflict as an alert with no reload", async () => {
    const getDocument = vi.fn().mockResolvedValue(ok(doc, 200, 'W/"e1"'));
    await mount({ getDocument, create: vi.fn().mockResolvedValue(fail(409, "DOCUMENT_REVISION_LABEL_CONFLICT")) });
    await act(async () => button(m.open).click());
    await type(input(m.fieldLabel), "B");
    await submit();
    await settle();
    expect(getDocument).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[role=alert]")!.textContent).toBe(m.fieldErrors["DOCUMENT_REVISION_LABEL_CONFLICT"]);
  });

  it("keeps the form disabled and announces stale state until the reload finishes", async () => {
    let finishReload!: (frame: ReturnType<typeof ok>) => void;
    const getDocument = vi.fn().mockResolvedValueOnce(ok(doc, 200, 'W/"e1"'))
      .mockImplementation(() => new Promise((resolve) => { finishReload = resolve; }));
    const create = vi.fn().mockResolvedValue(fail(409, "PRECONDITION_FAILED_STALE"));
    await mount({ getDocument, create });
    await act(async () => button(m.open).click());
    await type(input(m.fieldLabel), "B");
    await submit();
    expect(button(m.submit).disabled).toBe(true);
    expect(input(m.fieldLabel).disabled).toBe(true);
    expect([...container.querySelectorAll("[role=status]")].some((node) => node.textContent === m.stale)).toBe(true);
    await submit();
    expect(create).toHaveBeenCalledTimes(1);
    await act(async () => finishReload(ok({ ...doc, revision: 2 }, 200, 'W/"e2"')));
    expect(button(m.submit).disabled).toBe(false);
    expect(input(m.fieldLabel).value).toBe("B");
  });

  it.each(["FAILED", "PARTIAL"])("announces the catalog text for a %s scan and never creates the revision", async (scanState) => {
    const create = vi.fn();
    await mount({ scanState, create });
    await act(async () => button(m.open).click());
    await type(input(m.fieldLabel), "B");
    await submit();
    await act(async () => { await new Promise((r) => setTimeout(r, 1200)); });
    const text = [...container.querySelectorAll("[role=status],[role=alert]")].map((n) => n.textContent).join("|");
    expect(text).toContain("Xử lý tệp thất bại. Hãy tải tệp lên lại.");
    expect(container.textContent).not.toContain("server secret text");
    expect(create).not.toHaveBeenCalled();
  });
});

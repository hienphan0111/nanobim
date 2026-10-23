// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtures } from "./fixtures.js";
import { createMockBridge } from "./mock-bridge.js";
import { DocumentDetailPanel } from "../src/renderer/pages/document-detail.js";
import { documentDetailMessages } from "../src/renderer/pages/document-detail-messages.js";

const m = documentDetailMessages.revision;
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
const settle = (ms = 20) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const submit = () => act(async () => container.querySelector("form[aria-label]")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

async function mount(over: { bridge?: ReturnType<typeof createMockBridge>; decision?: () => { allowed: boolean } } = {}) {
  const fixtures = createFixtures();
  const [projectId, docs] = [...fixtures.documentsByProject].find(([, d]) => d.length > 0)!;
  const doc = docs[0]!;
  const bridge = over.bridge ?? createMockBridge({ latencyMs: 0, fixtures });
  const getDocument = vi.spyOn(bridge.shared, "getDocument");
  const create = vi.spyOn(bridge.shared, "createDocumentRevision");
  const upload = vi.spyOn(bridge.assets, "upload");
  const onRevised = vi.fn();
  await act(async () => root.render(
    <DocumentDetailPanel
      api={bridge} projectId={projectId} documentId={doc.id} canRevise onRevised={onRevised}
      offlineDecision={over.decision as never} onClose={() => undefined}
    />,
  ));
  await settle();
  return { bridge, getDocument, create, upload, onRevised, doc, projectId };
}
const revisionText = () => container.querySelector("dl")!.textContent!;

describe("document detail new revision", () => {
  it("exposes a labelled form, status and a date input", async () => {
    await mount();
    await act(async () => button(m.open).click());
    const form = container.querySelector(`form[aria-label="${m.title}"]`)!;
    expect(form).not.toBeNull();
    expect(input(m.fieldLabel)).not.toBeNull();
    expect(input(m.fieldDate).type).toBe("date");
    expect(form.querySelector("[role=status][aria-live=polite]")).not.toBeNull();
  });

  it("creates a revision and reloads the detail with the new revision", async () => {
    const t = await mount();
    expect(revisionText()).toContain(String(t.doc.revision));
    await act(async () => button(m.open).click());
    await type(input(m.fieldLabel), "B");
    await submit();
    await settle();
    expect(t.create).toHaveBeenCalledTimes(1);
    expect(t.getDocument).toHaveBeenCalledTimes(2);
    expect(revisionText()).toContain(String(t.doc.revision + 1));
    const header = t.create.mock.calls[0]![0].header;
    expect(header["If-Match"]).toBe(`W/"doc-${t.doc.id}-${t.doc.revision}"`);
    expect(container.textContent).toContain(m.created);
    expect(t.onRevised).toHaveBeenCalledTimes(1);
  });

  it("reloads after a stale 409, keeps the label and resubmits without a second upload", async () => {
    const t = await mount();
    await act(async () => button(m.open).click());
    // Another client changes the document after this page loaded.
    t.create.mockResolvedValueOnce({
      bridgeVersion: 1, requestId: "r", rendererSessionId: "s", method: "shared.createDocumentRevision", ok: false, statusCode: 409,
      error: { code: "PRECONDITION_FAILED_STALE", message: "stale", correlationId: "c", retryable: false },
    } as never);
    await type(input(m.fieldLabel), "B");
    await submit();
    await settle();
    expect(t.getDocument).toHaveBeenCalledTimes(2);
    expect(input(m.fieldLabel).value).toBe("B");
    expect(container.querySelector("[role=alert]")).toBeNull();
    await submit();
    await settle();
    expect(t.upload).toHaveBeenCalledTimes(1);
    expect(t.create).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain(m.created);
  });

  it("shows a label conflict as an alert and does not reload", async () => {
    const t = await mount();
    await act(async () => button(m.open).click());
    await type(input(m.fieldLabel), "B");
    await submit();
    await settle();
    await type(input(m.fieldLabel), "B");
    await submit();
    await settle();
    expect(t.getDocument).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[role=alert]")!.textContent).toBe(m.fieldErrors["DOCUMENT_REVISION_LABEL_CONFLICT"]);
  });

  it("disables the action while offline", async () => {
    await mount({ decision: () => ({ allowed: false }) });
    expect(button(m.open).disabled).toBe(true);
  });
});

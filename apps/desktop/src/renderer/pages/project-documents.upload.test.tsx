// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NetworkStatusStore, useOfflineDecision } from "../network-status.js";
import { fakeSource } from "../network-status.test-helpers.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { ProjectDocumentsView } from "./project-documents.js";
import { projectDocumentsMessages as pm } from "./project-documents-messages.js";

const m = pm.upload;
const MOCK_USER_ID = "00000000-0000-4000-8000-00000000a001";
const P = "11111111-1111-4111-8111-111111111111";
const REV = "22222222-2222-4222-8222-222222222222";
const JOB = "33333333-3333-4333-8333-333333333333";
const file = { handleId: "h1", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 3 };
const ok = (result: unknown) => ({ ok: true, statusCode: 200, result });
const err = (statusCode: number, code: string, details?: Record<string, unknown>) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...(details ? { details } : {}) },
});
const asset = (state: string) => ({ assetId: REV, sourceRevisionId: REV, sha256: "x", state, jobId: JOB });
const job = (state: string) => ({ jobId: JOB, state, progress: 0, correlationId: P });
const created = {
  id: P, projectId: P, code: "NEW-1", name: "Mới", kind: "DRAWING", sourceRevisionId: REV,
  currentRevisionId: REV, calcRunId: null, ownerId: MOCK_USER_ID, revision: 1, state: "READY",
};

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
  vi.useRealTimers();
});

const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
const input = (label: string) => [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
const type = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submit = () => act(async () => { container.querySelector("form[aria-label]")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

function fakeApi(over: Record<string, unknown> = {}) {
  const listDocuments = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
  const list = { result: { items: [], nextCursor: null } };
  return {
    listDocuments,
    pick: vi.fn().mockResolvedValue(ok({ cancelled: false, file })),
    upload: vi.fn().mockResolvedValue(ok({ uploadId: "u1", sha256: "abc", sizeBytes: 3 })),
    finalizeUpload: vi.fn().mockResolvedValue(ok(asset("READY"))),
    getJob: vi.fn().mockResolvedValue(ok({ jobId: JOB, state: "RUNNING", progress: 0, correlationId: P })),
    createDocument: vi.fn().mockResolvedValue(ok(created)),
    cancelJob: vi.fn().mockResolvedValue({ ...ok(job("CANCEL_REQUESTED")), statusCode: 202, etag: '"e2"' }),
    ...over,
    api() {
      return {
        shared: {
          listDocuments, getDocument: vi.fn(), listModels: vi.fn().mockResolvedValue(list), listReferences: vi.fn().mockResolvedValue(list),
          finalizeUpload: this.finalizeUpload, getJob: this.getJob, cancelJob: this.cancelJob, createDocument: this.createDocument, createDocumentRevision: vi.fn(),
        },
        assets: { export: vi.fn(), pick: this.pick, upload: this.upload },
      } as never;
    },
  };
}

async function mount(f: ReturnType<typeof fakeApi>, extra: { decision?: ReturnType<typeof useOfflineDecision>; events?: ReturnType<typeof fakeEvents> } = {}) {
  const events = extra.events ?? fakeEvents();
  await act(async () => root.render(
    <ProjectDocumentsView api={f.api()} events={events} projectId={P} canUpload userId={MOCK_USER_ID} offlineDecision={extra.decision} />,
  ));
  await act(async () => button(m.open).click());
  return events;
}
async function fill(code = "NEW-1", name = "Mới") {
  await type(input(m.fieldCode), code);
  await type(input(m.fieldName), name);
}

describe("upload document form", () => {
  it("exposes labelled fields, the kind enum and a polite status region", async () => {
    await mount(fakeApi());
    const form = container.querySelector("form[aria-label]")!;
    expect(form.getAttribute("aria-label")).toBe(m.title);
    const status = container.querySelector("[role=status][aria-live=polite]")!;
    expect(status).not.toBeNull();
    const kinds = [...form.querySelectorAll("option")].map((o) => o.getAttribute("value"));
    expect(kinds).toEqual(["DRAWING", "PDF", "STATIC_REPORT", "CALCULATION_REPORT"]);
  });

  it("is hidden when assets.upload is not enabled", async () => {
    const f = fakeApi();
    await act(async () => root.render(<ProjectDocumentsView api={f.api()} events={fakeEvents()} projectId={P} />));
    expect(container.textContent).not.toContain(m.open);
  });

  it("creates the document with the signed-in owner and the READY source", async () => {
    const f = fakeApi();
    await mount(f);
    await fill();
    await submit();
    await settle();
    expect(f.createDocument).toHaveBeenCalledTimes(1);
    expect(f.createDocument.mock.calls[0]![0]).toEqual({
      path: { projectId: P },
      body: { code: "NEW-1", name: "Mới", kind: "DRAWING", sourceRevisionId: REV, calcRunId: null, ownerId: MOCK_USER_ID },
    });
    expect(f.listDocuments).toHaveBeenCalledTimes(2);
    expect(container.innerHTML).not.toMatch(/uploadUrl/);
  });

  it("disables inputs and submit while running and starts one run on a double submit", async () => {
    const f = fakeApi({ pick: vi.fn().mockReturnValue(new Promise(() => undefined)) });
    await mount(f);
    await fill();
    await submit();
    await submit();
    expect(f.pick).toHaveBeenCalledTimes(1);
    expect(button(m.submit).disabled).toBe(true);
    for (const i of container.querySelectorAll(`form[aria-label="${m.title}"] input, form[aria-label="${m.title}"] select`)) expect((i as HTMLInputElement).disabled).toBe(true);
    expect(container.querySelector("[role=status][aria-live=polite]")!.textContent).toBe(m.steps["picking"]);
  });

  it("requires code and name before sending anything", async () => {
    const f = fakeApi();
    await mount(f);
    await submit();
    expect(f.pick).not.toHaveBeenCalled();
    expect(container.querySelectorAll("[role=alert]")).toHaveLength(2);
  });

  it("blocks while offline and works again online", async () => {
    const net = fakeSource(true);
    const store = new NetworkStatusStore(net.source);
    const f = fakeApi();
    const api = f.api();
    const events = fakeEvents();
    function Gate() {
      const d = useOfflineDecision(store, "SIGNED_IN");
      return <ProjectDocumentsView api={api} events={events} projectId={P} canUpload userId={MOCK_USER_ID} offlineDecision={d} />;
    }
    await act(async () => root.render(<Gate />));
    await act(async () => button(m.open).click());
    await fill();
    await act(async () => net.fire("offline"));
    expect(container.textContent).toContain(m.offline);
    expect(button(m.submit).disabled).toBe(true);
    await submit();
    expect(f.pick).not.toHaveBeenCalled();
    await act(async () => net.fire("online"));
    expect(button(m.submit).disabled).toBe(false);
    store.dispose();
  });

  it.each([
    ["UPLOAD_HANDLE_INVALID", 410, undefined, m.errors["UPLOAD_HANDLE_INVALID"]],
    ["UPLOAD_FILE_CHANGED", 409, undefined, m.errors["UPLOAD_FILE_CHANGED"]],
    ["UPLOAD_REJECTED", 422, { backendCode: "UPLOAD_TOO_LARGE" }, m.rejectedBy["UPLOAD_TOO_LARGE"]],
    ["UPLOAD_REJECTED", 422, { backendCode: "SOMETHING_NEW" }, m.errors["UPLOAD_REJECTED"]],
    ["UPLOAD_TRANSPORT_FAILED", 502, undefined, m.errors["UPLOAD_TRANSPORT_FAILED"]],
  ])("shows a Vietnamese message for %s", async (code, status, details, message) => {
    const f = fakeApi({ upload: vi.fn().mockResolvedValue(err(status as number, code as string, details as Record<string, unknown> | undefined)) });
    await mount(f);
    await fill();
    await submit();
    await settle();
    const alert = container.querySelector("[role=alert]")!;
    expect(alert.textContent).toBe(message);
    expect(container.textContent).not.toContain(code as string);
    expect(container.textContent).not.toContain("raw ");
  });

  it("offers a retry for a transport failure that calls assets.upload again", async () => {
    const f = fakeApi({ upload: vi.fn().mockResolvedValueOnce(err(502, "UPLOAD_TRANSPORT_FAILED")).mockResolvedValue(ok({ uploadId: "u2", sha256: "abc", sizeBytes: 3 })) });
    await mount(f);
    await fill();
    await submit();
    await settle();
    await act(async () => button(m.retry).click());
    await settle();
    expect(f.upload).toHaveBeenCalledTimes(2);
    expect(f.pick).toHaveBeenCalledTimes(1);
    expect(f.createDocument).toHaveBeenCalledTimes(1);
  });

  it("shows the rejected message for 409 SOURCE_NOT_READY with state REJECTED", async () => {
    const f = fakeApi({ createDocument: vi.fn().mockResolvedValue(err(409, "SOURCE_NOT_READY", { state: "REJECTED" })) });
    await mount(f);
    await fill();
    await submit();
    await settle();
    expect(container.querySelector("[role=alert]")!.textContent).toBe(m.errors["SOURCE_REJECTED"]);
    expect(f.listDocuments).toHaveBeenCalledTimes(1);
  });

  it("shows a code conflict on the field and creates again without uploading twice", async () => {
    const f = fakeApi({ createDocument: vi.fn().mockResolvedValueOnce(err(409, "DOCUMENT_CODE_CONFLICT")).mockResolvedValue(ok(created)) });
    await mount(f);
    await fill();
    await submit();
    await settle();
    expect(container.querySelector("[role=alert]")!.textContent).toBe(m.fieldErrors["DOCUMENT_CODE_CONFLICT"]);
    await type(input(m.fieldCode), "NEW-2");
    await submit();
    await settle();
    expect(f.upload).toHaveBeenCalledTimes(1);
    expect(f.createDocument).toHaveBeenCalledTimes(2);
    expect(f.createDocument.mock.calls[1]![0].body.code).toBe("NEW-2");
    expect(container.querySelector("[role=alert]")).toBeNull();
  });

  const unprocessable = (fieldErrors: { path: string; code: string; message: string }[]) => ({
    ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED", message: "raw VALIDATION_FAILED", retryable: false, fieldErrors },
  });

  it("shows 422 field errors on the field", async () => {
    const f = fakeApi({ createDocument: vi.fn().mockResolvedValue(unprocessable([{ path: "/name", code: "maxLength", message: "" }])) });
    await mount(f);
    await fill();
    await submit();
    await settle();
    const alerts = [...container.querySelectorAll("[role=alert]")];
    expect(alerts.map((a) => a.textContent)).toEqual([m.invalidField]);
    expect(alerts[0]!.previousElementSibling!.textContent).toContain(m.fieldName);
  });

  it("shows a form-level error for a 422 on a path without an input", async () => {
    const f = fakeApi({ createDocument: vi.fn().mockResolvedValue(unprocessable([{ path: "/ownerId", code: "OWNER_NOT_ELIGIBLE", message: "" }])) });
    await mount(f);
    await fill();
    await submit();
    await settle();
    const alerts = [...container.querySelectorAll("[role=alert]")];
    expect(alerts.map((a) => a.textContent)).toEqual([m.genericError]);
  });

  it("re-polls on source.ready for its revision only and stops after unmount", async () => {
    const f = fakeApi({ finalizeUpload: vi.fn().mockResolvedValue(ok(asset("PROCESSING"))) });
    const events = await mount(f);
    await fill();
    await submit();
    await settle();
    expect(container.querySelector("[role=status][aria-live=polite]")!.textContent).toBe(m.steps["scanning"]);
    const event = (revision: string, eventId: string) => ({
      eventId, type: "source.ready", projectId: P, payload: { sourceRevisionId: revision },
    });
    await act(async () => events.emit(event("44444444-4444-4444-8444-444444444444", "e1")));
    await settle();
    expect(f.getJob).not.toHaveBeenCalled();
    await act(async () => events.emit(event(REV, "e2")));
    await settle();
    expect(f.getJob).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<p />));
    const calls = f.getJob.mock.calls.length;
    await act(async () => { await new Promise((r) => setTimeout(r, 1200)); });
    expect(f.getJob).toHaveBeenCalledTimes(calls);
  });

  describe("cancel processing", () => {
    const scanningApi = (over: Record<string, unknown> = {}) => fakeApi({
      finalizeUpload: vi.fn().mockResolvedValue(ok(asset("PROCESSING"))),
      getJob: vi.fn().mockResolvedValue({ ...ok(job("RUNNING")), etag: '"e1"' }),
      ...over,
    });
    const status = () => container.querySelector("[role=status][aria-live=polite]")!.textContent;
    const cancelBtn = () => button(m.cancelProcessing);
    async function toScanning(f: ReturnType<typeof fakeApi>, poll = true) {
      await mount(f);
      await fill();
      await submit();
      if (poll) await act(async () => { await new Promise((r) => setTimeout(r, 1100)); });
    }

    it("is disabled without an etag, enabled after the first frame, and replaces the local cancel", async () => {
      await toScanning(scanningApi({ getJob: vi.fn().mockReturnValue(new Promise(() => undefined)) }), false);
      await settle();
      expect(cancelBtn().disabled).toBe(true);
      expect(container.querySelector(`label input[maxlength="2000"]`)).not.toBeNull();
      expect(button(m.cancel)).toBeUndefined();
      expect(input(m.cancelReason).value).toBe(m.defaultCancelReason);
    });

    it("sends cancelJob once with the default reason and announces the cancelled job", async () => {
      const f = scanningApi({
        cancelJob: vi.fn().mockResolvedValue({ ...ok(job("CANCELLED")), statusCode: 200, etag: '"e2"' }),
      });
      await toScanning(f);
      await settle();
      expect(cancelBtn().disabled).toBe(false);
      await act(async () => cancelBtn().click());
      await settle();
      expect(f.cancelJob).toHaveBeenCalledTimes(1);
      expect(f.cancelJob.mock.calls[0]![0].body).toEqual({ reason: m.defaultCancelReason });
      expect(status()).toBe(m.steps["cancelled-remote"]);
      expect(container.textContent).not.toContain(m.steps["ready"]!);
      expect(f.createDocument).not.toHaveBeenCalled();
    });

    it.each(["FAILED", "PARTIAL"])("shows the catalog text for a polled %s scan and never creates the document", async (state) => {
      const f = scanningApi({
        getJob: vi.fn().mockResolvedValue({ ...ok({ ...job(state), error: { code: "X", message: "server secret text", correlationId: P, retryable: false } }), etag: '"e1"' }),
      });
      await toScanning(f);
      await settle();
      expect(container.querySelector("[role=alert]")!.textContent).toBe("Xử lý tệp thất bại. Hãy tải tệp lên lại.");
      expect(container.textContent).not.toContain("server secret text");
      expect(container.textContent).not.toContain(m.steps["ready"]!);
      expect(f.createDocument).not.toHaveBeenCalled();
    });

    it("shows the ready result plus the too-late notice for an already-succeeded job", async () => {
      const f = scanningApi({
        cancelJob: vi.fn().mockResolvedValue(err(409, "JOB_ALREADY_TERMINAL", { job: job("SUCCEEDED") })),
      });
      await toScanning(f);
      await act(async () => cancelBtn().click());
      await settle();
      expect(status()).toContain(m.cancelNotices["CANCEL_TOO_LATE"]!);
      expect(status()).toContain(m.created);
    });

    it.each([
      [403, "FORBIDDEN", m.cancelErrors["CANCEL_FORBIDDEN"]],
      [404, "NOT_FOUND", m.errors["JOB_NOT_FOUND"]],
    ])("shows a Vietnamese message for %s and no server text", async (statusCode, code, message) => {
      const f = scanningApi({ cancelJob: vi.fn().mockResolvedValue(err(statusCode, code)) });
      await toScanning(f);
      await act(async () => cancelBtn().click());
      await settle();
      expect(container.textContent).toContain(message);
      expect(container.textContent).not.toContain("raw ");
    });

    it("keeps the button enabled after a 5xx and shows the retryable message", async () => {
      const f = scanningApi({ cancelJob: vi.fn().mockResolvedValue(err(503, "UNAVAILABLE")) });
      await toScanning(f);
      await act(async () => cancelBtn().click());
      await settle();
      expect(status()).toContain(m.cancelErrors["CANCEL_RETRYABLE"]!);
      expect(cancelBtn().disabled).toBe(false);
      expect(container.textContent).not.toContain("raw ");
    });

    it("disables the button for an empty reason and sends nothing", async () => {
      const f = scanningApi();
      await toScanning(f);
      await type(input(m.cancelReason), "");
      expect(cancelBtn().disabled).toBe(true);
      await act(async () => cancelBtn().click());
      expect(f.cancelJob).not.toHaveBeenCalled();
    });

    it("disables the button while offline", async () => {
      const net = fakeSource(true);
      const store = new NetworkStatusStore(net.source);
      const f = scanningApi();
      const api = f.api();
      const events = fakeEvents();
      function Gate() {
        const d = useOfflineDecision(store, "SIGNED_IN");
        return <ProjectDocumentsView api={api} events={events} projectId={P} canUpload userId={MOCK_USER_ID} offlineDecision={d} />;
      }
      await act(async () => root.render(<Gate />));
      await act(async () => button(m.open).click());
      await fill();
      await submit();
      await act(async () => { await new Promise((r) => setTimeout(r, 1100)); });
      expect(cancelBtn().disabled).toBe(false);
      await act(async () => net.fire("offline"));
      expect(cancelBtn().disabled).toBe(true);
      store.dispose();
    });
  });
});

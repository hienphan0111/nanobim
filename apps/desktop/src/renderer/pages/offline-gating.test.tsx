// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NetworkStatusStore, useOfflineDecision } from "../network-status.js";
import { fakeSource } from "../network-status.test-helpers.js";
import { IssueCreateForm } from "./issue-create.js";
import { IssueDetailPanel } from "./issue-detail.js";
import { DocumentDownload } from "./document-detail.js";
import { issueCreateMessages as cm } from "./issue-create-messages.js";
import { issueTransitionMessages as tm } from "./issue-transition-messages.js";
import { issueCommentMessages as com } from "./issue-comment-messages.js";
import { documentDownloadMessages as dm } from "./document-download-messages.js";
import type { DocumentDto } from "./document-detail-controller.js";

const P = "p1";
const I = "i1";
const U = "33333333-3333-4333-8333-333333333333";

let container: HTMLDivElement;
let root: Root;
let store: NetworkStatusStore;
let net: ReturnType<typeof fakeSource>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  net = fakeSource(true);
  store = new NetworkStatusStore(net.source);
});
afterEach(async () => {
  await act(async () => root.unmount());
  store.dispose();
  container.remove();
  vi.unstubAllGlobals();
});

function Gate({ children }: { children: (d: ReturnType<typeof useOfflineDecision>) => React.ReactNode }) {
  return <>{children(useOfflineDecision(store, "SIGNED_IN"))}</>;
}
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
const setNet = (type: "online" | "offline") => act(async () => net.fire(type));
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submit = (form: Element) => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

describe("issue create form offline", () => {
  it("blocks, keeps input, and re-enables with one call after reconnect", async () => {
    const createIssue = vi.fn().mockResolvedValue({ result: {}, statusCode: 201 });
    const api = { shared: { createIssue } };
    await act(async () => root.render(
      <Gate>{(d) => <IssueCreateForm api={api} projectId={P} userId={U} onCreated={() => {}} onCancel={() => {}} offlineDecision={d} />}</Gate>,
    ));
    const form = container.querySelector("form")!;
    await type(form.querySelector("input")!, "Crack");
    await setNet("offline");
    expect(container.textContent).toContain(cm.offline);
    expect(button(cm.submit).disabled).toBe(true);
    await submit(form);
    expect(createIssue).not.toHaveBeenCalled();
    expect(form.querySelector("input")!.value).toBe("Crack");
    await setNet("online");
    expect(container.textContent).not.toContain(cm.offline);
    expect(button(cm.submit).disabled).toBe(false);
    expect(form.querySelector("input")!.value).toBe("Crack");
    expect(createIssue).not.toHaveBeenCalled();
    await submit(form);
    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it("does not cancel an in-flight submit when the network drops", async () => {
    let resolve!: (v: unknown) => void;
    const createIssue = vi.fn().mockReturnValue(new Promise((r) => { resolve = r; }));
    const onCreated = vi.fn();
    const api = { shared: { createIssue } };
    await act(async () => root.render(
      <Gate>{(d) => <IssueCreateForm api={api} projectId={P} userId={U} onCreated={onCreated} onCancel={() => {}} offlineDecision={d} />}</Gate>,
    ));
    const form = container.querySelector("form")!;
    await type(form.querySelector("input")!, "Crack");
    await submit(form);
    await setNet("offline");
    await act(async () => resolve({ result: {}, statusCode: 201 }));
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });
});

describe("issue detail forms offline", () => {
  const issue = { id: I, projectId: P, revision: 1, allowedActions: ["REOPEN"], status: "OPEN", title: "t", assigneeId: "u", source: { kind: "MODEL" }, createdAt: "2026-10-18T23:30:00Z" };
  it("blocks transition and comment submits, then allows one call each online", async () => {
    const getIssue = vi.fn().mockResolvedValue({ result: issue, etag: '"1"' });
    const transitionIssue = vi.fn().mockResolvedValue({ error: { code: "x" }, statusCode: 400 });
    const addIssueComment = vi.fn().mockResolvedValue({ error: { code: "x" }, statusCode: 400 });
    const api = { shared: { getIssue, transitionIssue, addIssueComment, listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn() }, assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() } };
    await act(async () => root.render(
      <Gate>{(d) => <IssueDetailPanel api={api} projectId={P} issueId={I} timezone="UTC" onClose={() => {}} offlineDecision={d} />}</Gate>,
    ));
    await act(async () => button(tm.actions.REOPEN).click());
    await setNet("offline");
    expect(container.textContent).toContain(tm.offline);
    expect(container.textContent).toContain(com.offline);
    expect(button(tm.submit).disabled).toBe(true);
    expect(button(com.submit).disabled).toBe(true);
    const forms = container.querySelectorAll("form");
    const note = container.querySelector("textarea")!;
    await type(note, "keep");
    const comment = container.querySelectorAll("textarea")[1]!;
    await type(comment, "hello");
    for (const f of forms) await submit(f);
    expect(transitionIssue).not.toHaveBeenCalled();
    expect(addIssueComment).not.toHaveBeenCalled();
    await setNet("online");
    expect(button(tm.submit).disabled).toBe(false);
    expect(button(com.submit).disabled).toBe(false);
    expect(container.querySelector("textarea")!.value).toBe("keep");
    expect(container.querySelectorAll("textarea")[1]!.value).toBe("hello");
    expect(transitionIssue).not.toHaveBeenCalled();
    expect(addIssueComment).not.toHaveBeenCalled();
    for (const f of forms) await submit(f);
    expect(transitionIssue).toHaveBeenCalledTimes(1);
    expect(addIssueComment).toHaveBeenCalledTimes(1);
  });

  it.each(["success", "error"])("handles in-flight transition and comment %s replies after going offline", async (outcome) => {
    let resolveTransition!: (value: unknown) => void;
    let resolveComment!: (value: unknown) => void;
    const getIssue = vi.fn().mockResolvedValue({ result: issue, etag: '"1"' });
    const transitionIssue = vi.fn().mockReturnValue(new Promise((resolve) => { resolveTransition = resolve; }));
    const addIssueComment = vi.fn().mockReturnValue(new Promise((resolve) => { resolveComment = resolve; }));
    const api = { shared: { getIssue, transitionIssue, addIssueComment, listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn() }, assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() } };
    await act(async () => root.render(
      <Gate>{(d) => <IssueDetailPanel api={api} projectId={P} issueId={I} timezone="UTC" onClose={() => {}} offlineDecision={d} />}</Gate>,
    ));
    await act(async () => button(tm.actions.REOPEN).click());
    await type(container.querySelectorAll("textarea")[0]!, "why");
    await type(container.querySelectorAll("textarea")[1]!, "hello");
    for (const form of container.querySelectorAll("form")) await submit(form);
    await setNet("offline");
    for (const form of container.querySelectorAll("form")) await submit(form);
    await act(async () => {
      if (outcome === "success") {
        getIssue.mockResolvedValue({ result: { ...issue, status: "TRIAGED" }, etag: '"2"' });
        resolveTransition({ result: { ...issue, status: "TRIAGED" } });
        const created = { id: "c1", issueId: I, authorId: U, text: "hello", attachmentRevisionIds: [], createdAt: issue.createdAt };
        api.shared.listIssueActivity.mockResolvedValue({ result: { items: [{ id: "c1", issueId: I, at: issue.createdAt, actorId: U, kind: "COMMENTED", note: "hello", fromStatus: null, toStatus: null, previousAssigneeId: null, newAssigneeId: null, changedFields: [], evidenceRevisionIds: [], repairRevisionId: null }], nextCursor: null } });
        resolveComment({ result: created });
      } else {
        resolveTransition({ error: { code: "OFFLINE_TEST_FAILURE" }, statusCode: 503 });
        resolveComment({ error: { code: "OFFLINE_TEST_FAILURE" }, statusCode: 503 });
      }
    });
    // An accepted transition closes its form; a failed one keeps its submit blocked offline.
    if (outcome === "error") expect(button(tm.submit).disabled).toBe(true);
    expect(button(com.submit).disabled).toBe(true);
    if (outcome === "success") {
      // The accepted transition closes its form.
      expect(container.textContent).not.toContain(tm.offline);
      expect(container.querySelector(".thread-item p")?.textContent).toBe("hello");
      expect(container.querySelectorAll("textarea")[0]!.value).toBe("");
      expect(getIssue).toHaveBeenCalledTimes(3);
    } else {
      expect([...container.querySelectorAll('[role="alert"]')].map((el) => el.textContent)).toEqual([
        expect.stringContaining("OFFLINE_TEST_FAILURE"),
        expect.stringContaining("OFFLINE_TEST_FAILURE"),
      ]);
      expect(container.querySelectorAll("textarea")[1]!.value).toBe("hello");
    }
    await setNet("online");
    if (outcome === "error") expect(button(tm.submit).disabled).toBe(false);
    expect(button(com.submit).disabled).toBe(false);
    expect(transitionIssue).toHaveBeenCalledTimes(1);
    expect(addIssueComment).toHaveBeenCalledTimes(1);
  });
});

describe("document download offline", () => {
  const doc: DocumentDto = {
    id: "d1", projectId: P, code: "A", name: "n", kind: "DRAWING", sourceRevisionId: "r", currentRevisionId: "r",
    calcRunId: null, ownerId: "o", revision: 1, state: "READY",
  };
  it("blocks the download button offline and allows one export online", async () => {
    const exp = vi.fn().mockResolvedValue({ result: { saved: true } });
    const api = { assets: { export: exp } };
    await act(async () => root.render(
      <Gate>{(d) => <DocumentDownload api={api} projectId={P} document={doc} offlineDecision={d} />}</Gate>,
    ));
    await setNet("offline");
    expect(container.textContent).toContain(dm.offline);
    expect(button(dm.action).disabled).toBe(true);
    await act(async () => button(dm.action).click());
    expect(exp).not.toHaveBeenCalled();
    await setNet("online");
    expect(button(dm.action).disabled).toBe(false);
    expect(exp).not.toHaveBeenCalled();
    await act(async () => button(dm.action).click());
    expect(exp).toHaveBeenCalledTimes(1);
  });
});

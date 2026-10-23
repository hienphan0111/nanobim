// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeEvents } from "../src/renderer/project-events.test-helpers.js";
import { ProjectDocumentsView } from "../src/renderer/pages/project-documents.js";
import { projectDocumentsMessages as pm } from "../src/renderer/pages/project-documents-messages.js";
import { createFixtures, MOCK_USER_ID } from "./fixtures.js";
import { createMockBridge } from "./mock-bridge.js";

const m = pm.upload;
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

/** A REJECTED source is polled once (1 s) before createDocument reports it. */
async function run(rejectUploads: boolean) {
  const fixtures = createFixtures();
  const projectId = [...fixtures.documentsByProject.keys()][0]!;
  const bridge = createMockBridge({ latencyMs: 0, fixtures, rejectUploads: () => rejectUploads });
  const listDocuments = vi.spyOn(bridge.shared, "listDocuments");
  await act(async () => root.render(
    <ProjectDocumentsView api={bridge} events={fakeEvents()} projectId={projectId} canUpload userId={MOCK_USER_ID} />,
  ));
  await settle();
  await act(async () => button(m.open).click());
  await type(input(m.fieldCode), "UP-001");
  await type(input(m.fieldName), "Tài liệu mới");
  const calls = listDocuments.mock.calls.length;
  await act(async () => container.querySelector("form[aria-label]")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await settle(rejectUploads ? 1_200 : 20);
  return { calls, listDocuments };
}

describe("upload document against the mock bridge", () => {
  it("adds the document to the list through pick → upload → finalize → create", async () => {
    const { calls, listDocuments } = await run(false);
    expect(container.textContent).toContain("UP-001");
    expect(container.textContent).toContain(m.created);
    expect(listDocuments.mock.calls.length).toBe(calls + 1);
  });

  it("shows the rejected message when the source is REJECTED", async () => {
    await run(true);
    expect(container.querySelector("[role=alert]")!.textContent).toBe(m.errors["SOURCE_REJECTED"]);
    expect(container.textContent).not.toContain("UP-001");
  });
});

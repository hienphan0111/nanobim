// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RevitContext } from "./revit-connection-controller.js";
import { CurrentProjectStore } from "../current-project.js";
import { PageOutlet, type PageProps } from "./registry.js";
import { SnapshotResultView } from "./snapshot-result.js";
import type { SnapshotView } from "./snapshot-controller.js";

let emit: ((c: RevitContext[]) => void) | undefined;
vi.mock("./revit-connection.js", () => ({
  RevitConnectionSection: (p: { onContexts?: (c: RevitContext[]) => void }) => {
    emit = p.onContexts;
    return <p>revit-section</p>;
  },
  RevitConnectionSignedOut: () => <p>revit-signed-out</p>,
}));

const ctxA: RevitContext = { bindingId: "BIND-A", sessionId: "S1", documentKey: "DOCKEY-A", epoch: 1, revitBuild: "25" };
const doc = { sessionId: "S1", documentKey: "DOCKEY-A", displayName: "A.rvt", active: true, revitMajor: 2025, identityKind: "CENTRAL", epoch: 1 };
const frame = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const snapshotPage = {
  ...frame, method: "local.startSnapshot", ok: true, statusCode: 200,
  result: {
    snapshotId: "s1", state: "COMPLETE", epochStart: 1, epochEnd: 1, scopeHash: "hash", nextCursor: null,
    elements: [{ uniqueId: "uid-1", documentKey: "DOCKEY-A", linkInstancePath: [], parameters: [] }],
    coverage: { expected: 1, read: 1, failed: 0, unsupported: 0 },
  },
};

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
});

async function renderPage() {
  const project = new CurrentProjectStore();
  project.select({ projectId: "p1", code: "P", name: "P", timezone: "UTC" });
  const props = {
    api: {
      local: {
        localHandshake: vi.fn(), localContext: vi.fn(),
        listOpenDocuments: vi.fn(async () => ({ ...frame, ok: true, statusCode: 200, result: { deviceId: "d", items: [doc] } })),
        startSnapshot: vi.fn(async () => snapshotPage), getSnapshotPage: vi.fn(),
        captureViewpoint: vi.fn(), getViewpointImage: vi.fn(), focusViewpoint: vi.fn(),
      },
    },
    events: {},
    bootstrap: { authState: "SIGNED_IN", userId: "u1", enabledMethods: ["local.localHandshake", "local.localContext"], agentState: "READY", agentBuildHash: null },
    project,
    preferences: {},
    deps: {
      clock: { setTimeout: () => 0, clearTimeout: () => undefined },
      visibility: { isVisible: () => true, subscribe: () => () => undefined },
      newIntentId: () => "intent",
      hashScope: () => "hash",
    },
  } as unknown as PageProps;
  await act(async () => root.render(<PageOutlet route="model-check" {...props} />));
  await act(async () => emit?.([ctxA]));
}

const done = (state: "COMPLETE" | "PARTIAL" | "STALE" | "FAILED"): SnapshotView => ({
  kind: "DONE", state, epochStart: 1, epochEnd: 2,
  coverage: { expected: 10, read: 4, failed: 6, unsupported: 0 },
  elements: [{ uniqueId: "uid-1", documentKey: "K", linkInstancePath: [], parameters: [] }],
});
const show = (view: SnapshotView) => act(async () => root.render(<SnapshotResultView view={view} fields={["builtin:A"]} />));

describe("Model check page markup", () => {
  it("renders the heading and puts picker and scope inputs in field/filter wrappers", async () => {
    await renderPage();
    expect(container.querySelector(".app-heading h1")?.textContent).toBe("Kiểm tra mô hình");
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector("label.field, .field")?.querySelector("select.filter#model-check-model")).not.toBeNull();
    expect(container.querySelector("label.field textarea#model-check-fields, .field textarea#model-check-fields")).not.toBeNull();
    expect(container.querySelector("form button.button.primary")?.textContent).toBe("Chạy snapshot");
    expect(container.querySelectorAll(".panel").length).toBeGreaterThan(1);
  });

  it("shows a completed snapshot as a blue note with a data table", async () => {
    await renderPage();
    await act(async () => (container.querySelector("form button.button.primary") as HTMLButtonElement).click());
    expect(container.querySelector(".note.blue")).not.toBeNull();
    expect(container.querySelector(".table-scroll > table.data-table")).not.toBeNull();
    expect(container.querySelector(".table-bottom .button.small")).not.toBeNull();
  });

  it("shows PARTIAL and STALE as amber notes", async () => {
    await show(done("PARTIAL"));
    expect(container.querySelector(".note.amber")).not.toBeNull();
    expect(container.querySelector("table.data-table")).not.toBeNull();
    await show(done("STALE"));
    expect(container.querySelector(".note.amber")).not.toBeNull();
    expect(container.querySelector("table")).toBeNull();
  });

  it("shows a failure as a red alert note", async () => {
    await show(done("FAILED"));
    expect(container.querySelector(".note.red[role=alert]")).not.toBeNull();
    await show({ kind: "ERROR", errorKind: "UNKNOWN" });
    expect(container.querySelector(".note.red[role=alert]")).not.toBeNull();
  });
});

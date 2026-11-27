// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RevitContext } from "./revit-connection-controller.js";
import { CurrentProjectStore } from "../current-project.js";
import { PageOutlet, type PageProps } from "./registry.js";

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
const page = (state = "COMPLETE") => ({
  ...frame, method: "local.startSnapshot", ok: true, statusCode: 200,
  result: {
    snapshotId: "snap-1", state, epochStart: 1, epochEnd: 1, scopeHash: "hash", nextCursor: null,
    elements: state === "STALE" || state === "FAILED" ? [] : [{ uniqueId: "uid-1", documentKey: "DOCKEY-A", linkInstancePath: [], parameters: [] }],
    coverage: { expected: 1, read: 1, failed: 0, unsupported: 0 },
  },
});
const published = (state = "COMPLETE") => ({ ...frame, method: "desktop.publishSnapshot", ok: true, statusCode: 200, result: { id: "srv", state, elementCount: 3 } });
const failure = (code: string) => ({ ...frame, method: "desktop.publishSnapshot", ok: false, statusCode: 404, error: { code, message: "m", correlationId: "c", retryable: false } });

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
  vi.restoreAllMocks();
});

function setup(opts: { state?: string; enabled?: boolean; publish?: ReturnType<typeof vi.fn> } = {}) {
  const publishSnapshot = opts.publish ?? vi.fn(async () => published());
  const startSnapshot = vi.fn(async () => page(opts.state));
  const project = new CurrentProjectStore();
  project.select({ projectId: "p1", code: "P", name: "P", timezone: "UTC" });
  const enabledMethods = ["local.localHandshake", "local.localContext", ...(opts.enabled === false ? [] : ["desktop.publishSnapshot"])];
  const props = {
    api: {
      local: {
        localHandshake: vi.fn(), localContext: vi.fn(), startSnapshot, getSnapshotPage: vi.fn(),
        listOpenDocuments: vi.fn(async () => ({ ...frame, ok: true, statusCode: 200, result: { deviceId: "d", items: [doc] } })),
        captureViewpoint: vi.fn(), getViewpointImage: vi.fn(), focusViewpoint: vi.fn(),
      },
      desktop: { publishSnapshot },
    },
    events: {},
    bootstrap: { authState: "SIGNED_IN", userId: "u1", enabledMethods, agentState: "READY", agentBuildHash: null },
    project,
    preferences: {},
    deps: {
      clock: { setTimeout: () => 0, clearTimeout: () => undefined },
      visibility: { isVisible: () => true, subscribe: () => () => undefined },
      newIntentId: () => "intent",
      hashScope: () => "hash",
    },
  } as unknown as PageProps;
  return { props, publishSnapshot, startSnapshot };
}
const buttons = () => [...container.querySelectorAll("button")];
const runButton = () => buttons().find((b) => b.textContent === "Chạy snapshot") as HTMLButtonElement;
const publishButton = () => buttons().find((b) => /^(Lưu snapshot lên server|Đang lưu…)$/.test(b.textContent ?? ""));
const click = (el: HTMLElement) => act(async () => el.click());
async function runSnapshot(t: ReturnType<typeof setup>) {
  await act(async () => root.render(<PageOutlet route="model-check" {...t.props} />));
  await act(async () => emit?.([ctxA]));
  await click(runButton());
}

describe("ModelCheckPage snapshot publish", () => {
  it.each(["COMPLETE", "PARTIAL"])("shows the button for %s", async (state) => {
    const t = setup({ state });
    await runSnapshot(t);
    expect(publishButton()).toBeDefined();
  });

  it.each(["STALE", "FAILED"])("hides the button for %s", async (state) => {
    const t = setup({ state });
    await runSnapshot(t);
    expect(publishButton()).toBeUndefined();
  });

  it("hides the button before a snapshot and when the method is not enabled", async () => {
    const t = setup();
    await act(async () => root.render(<PageOutlet route="model-check" {...t.props} />));
    await act(async () => emit?.([ctxA]));
    expect(publishButton()).toBeUndefined();
    const off = setup({ enabled: false });
    await runSnapshot(off);
    expect(container.textContent).toContain("A.rvt");
    expect(publishButton()).toBeUndefined();
  });

  it("sends the exact request of the snapshot and shows the success line", async () => {
    const t = setup();
    await runSnapshot(t);
    await click(publishButton()!);
    expect(t.publishSnapshot).toHaveBeenCalledTimes(1);
    const arg = t.publishSnapshot.mock.calls[0]![0];
    expect(arg).toEqual({
      projectId: "p1",
      snapshotId: "snap-1",
      expectedContext: ctxA,
      scope: { kind: "SELECTED_ELEMENTS", elementRefs: [], includeLinks: false, scopeHash: "hash" },
      fields: expect.any(Array),
    });
    expect(JSON.stringify(t.publishSnapshot.mock.calls[0])).not.toMatch(/intentId|Idempotency/);
    expect(container.textContent).toContain("Đã lưu snapshot lên server (3 phần tử)");
    expect(container.textContent).not.toContain("Snapshot chưa đủ (PARTIAL)");
  });

  it("adds the PARTIAL line for a partial server snapshot", async () => {
    const t = setup({ state: "PARTIAL", publish: vi.fn(async () => published("PARTIAL")) });
    await runSnapshot(t);
    await click(publishButton()!);
    expect(container.textContent).toContain("Đã lưu snapshot lên server (3 phần tử)");
    expect(container.textContent).toContain("Snapshot chưa đủ (PARTIAL)");
  });

  it("shows the NOT_FOUND message", async () => {
    const t = setup({ publish: vi.fn(async () => failure("NOT_FOUND")) });
    await runSnapshot(t);
    await click(publishButton()!);
    expect(container.textContent).toContain("Snapshot đã hết hạn trên máy, hãy đọc lại.");
  });

  it("disables the button while publishing, and a new snapshot clears the status and ignores the late reply", async () => {
    let release: (v: unknown) => void = () => undefined;
    const t = setup({ publish: vi.fn(() => new Promise((r) => { release = r; })) });
    await runSnapshot(t);
    await click(publishButton()!);
    expect((publishButton() as HTMLButtonElement).disabled).toBe(true);
    expect(publishButton()!.textContent).toBe("Đang lưu…");
    await click(runButton());
    await act(async () => release(published()));
    expect(container.textContent).not.toContain("Đã lưu snapshot lên server");
    expect((publishButton() as HTMLButtonElement).disabled).toBe(false);
  });
});

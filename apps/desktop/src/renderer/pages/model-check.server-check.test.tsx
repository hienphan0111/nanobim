// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RevitContext } from "./revit-connection-controller.js";
import type { SnapshotApi } from "./snapshot-controller.js";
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
const ctxB: RevitContext = { ...ctxA, bindingId: "BIND-B", documentKey: "DOCKEY-B" };
const doc = { sessionId: "S1", documentKey: "DOCKEY-A", displayName: "A.rvt", active: true, revitMajor: 2025, identityKind: "CENTRAL", epoch: 1 };
const frame = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const page = (state = "COMPLETE") => ({
  ...frame, method: "local.startSnapshot", ok: true, statusCode: 200,
  result: {
    snapshotId: "snap-1", state, epochStart: 1, epochEnd: 1, scopeHash: "hash", nextCursor: state === "READING" ? "cursor" : null,
    elements: state === "STALE" || state === "FAILED" ? [] : [{ uniqueId: "uid-1", documentKey: "DOCKEY-A", linkInstancePath: [], parameters: [] }],
    coverage: { expected: 1, read: 1, failed: 0, unsupported: 0 },
  },
});
const published = (state = "COMPLETE") => ({ ...frame, method: "desktop.publishSnapshot", ok: true, statusCode: 200, result: { id: "srv", state, elementCount: 3, scope: { kind: "SELECTED_ELEMENTS", elementRefs: [], includeLinks: false, scopeHash: "hash" } } });
const failure = (code: string) => ({ ...frame, method: "desktop.publishSnapshot", ok: false, statusCode: 404, error: { code, message: "m", correlationId: "c", retryable: false } });

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  emit = undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(opts: { state?: string; enabled?: boolean; publish?: ReturnType<typeof vi.fn> } = {}) {
  const publishSnapshot = opts.publish ?? vi.fn(async () => published());
  const startSnapshot = vi.fn(async (_request: Parameters<SnapshotApi["startSnapshot"]>[0]) => page(opts.state));
  const project = new CurrentProjectStore();
  project.select({ projectId: "p1", code: "P", name: "P", timezone: "UTC" });
  const enabledMethods = ["local.localHandshake", "local.localContext", ...(opts.enabled === false ? [] : ["desktop.publishSnapshot"])];
  const props = {
    api: {
      local: {
        localHandshake: vi.fn(), localContext: vi.fn(), startSnapshot, getSnapshotPage: vi.fn(),
        listOpenDocuments: vi.fn(async () => ({ ...frame, ok: true, statusCode: 200, result: { deviceId: "d", items: [doc, { ...doc, documentKey: ctxB.documentKey, displayName: "B.rvt" }] } })),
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

const shared = () => ({
  startCheck: vi.fn(async (..._a: unknown[]) => ({ ...frame, ok: true, statusCode: 202, result: { jobId: "22222222-2222-4222-8222-222222222222", state: "QUEUED", progress: 0, correlationId: "55555555-5555-4555-8555-555555555555" }, etag: "e" })),
  getJob: vi.fn(async (..._a: unknown[]) => ({ ...frame, ok: true, statusCode: 200, result: { jobId: "22222222-2222-4222-8222-222222222222", state: "RUNNING", progress: 0.3, correlationId: "55555555-5555-4555-8555-555555555555" }, etag: "e" })),
  cancelJob: vi.fn(),
  getCheckRun: vi.fn(),
  listCheckRuns: vi.fn(async (..._a: unknown[]) => ({ ...frame, ok: true, statusCode: 200, result: { items: [], nextCursor: null } })),
  listFindings: vi.fn(),
  listRulesetVersions: vi.fn(async (..._a: unknown[]) => ({ ...frame, ok: true, statusCode: 200, result: { items: [{ id: "rv1", rulesetId: "rs", version: 2, title: "Baseline", source: "SYSTEM_BASELINE", rules: [] }], nextCursor: null } })),
});
function withShared(t: ReturnType<typeof setup>, methods = ["shared.startCheck", "shared.listCheckRuns", "shared.listRulesetVersions"]) {
  const s = shared();
  const props = t.props as unknown as { api: Record<string, unknown>; bootstrap: { enabledMethods: string[] } };
  props.api.shared = s;
  props.bootstrap.enabledMethods.push(...methods);
  return s;
}
const checkButton = () => buttons().find((b) => b.textContent === "Kiểm tra trên server") as HTMLButtonElement;

describe("ModelCheckPage server check", () => {
  it("keeps start disabled until publish succeeds, then starts against the server snapshot id", async () => {
    const t = setup();
    const s = withShared(t);
    await runSnapshot(t);
    expect(container.textContent).toContain("Baseline (phiên bản 2)");
    expect(checkButton().disabled).toBe(true);
    await click(publishButton()!);
    expect(checkButton().disabled).toBe(false);
    await click(checkButton());
    expect(s.startCheck).toHaveBeenCalledTimes(1);
    const body = (s.startCheck.mock.calls[0]![0] as { body: { snapshotId: string; rulesetVersionId: string } }).body;
    expect(body.snapshotId).toBe("srv");
    expect(body.rulesetVersionId).toBe("rv1");
    expect(buttons().some((b) => b.textContent === "Hủy")).toBe(true);
  });

  it("disables start when shared.startCheck is not enabled", async () => {
    const t = setup();
    withShared(t, ["shared.listCheckRuns", "shared.listRulesetVersions"]);
    await runSnapshot(t);
    await click(publishButton()!);
    expect(checkButton().disabled).toBe(true);
  });

  it("keeps the local results section labelled as local", async () => {
    const t = setup();
    withShared(t);
    await runSnapshot(t);
    expect(container.textContent).toContain("Kiểm tra cục bộ (trên máy này)");
    expect(container.textContent).toContain("Kiểm tra theo quy tắc");
  });
});

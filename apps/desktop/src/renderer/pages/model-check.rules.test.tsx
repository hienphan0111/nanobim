// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeApi, type BridgeResponse } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { RevitContext } from "./revit-connection-controller.js";
import type { ModelCheckTestSeams } from "./model-check.js";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { PageOutlet, type PageProps } from "./registry.js";

let emit: ((c: RevitContext[]) => void) | undefined;
vi.mock("./revit-connection.js", () => ({
  RevitConnectionSection: (p: { onContexts?: (c: RevitContext[]) => void }) => {
    emit = p.onContexts;
    return <p>revit-section</p>;
  },
  RevitConnectionSignedOut: () => <p>revit-signed-out</p>,
}));

const SESSION = "SESSION-SECRET-1";
const ctxA: RevitContext = { bindingId: "BIND-A", sessionId: SESSION, documentKey: "DOCKEY-A", epoch: 1, revitBuild: "25" };
const ctxB: RevitContext = { bindingId: "BIND-B", sessionId: SESSION, documentKey: "DOCKEY-B", epoch: 1, revitBuild: "25" };
const docs: BridgeResult<"local.listOpenDocuments">["items"] = [
  { sessionId: SESSION, documentKey: "DOCKEY-A", displayName: "A.rvt", active: true, revitMajor: 2025, identityKind: "CENTRAL", epoch: 1 },
  { sessionId: SESSION, documentKey: "DOCKEY-B", displayName: "B.rvt", active: false, revitMajor: 2025, identityKind: "CENTRAL", epoch: 1 },
];
const frame = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const page = (over: Partial<BridgeResult<"local.startSnapshot">> = {}) => ({
  ...frame, method: "local.startSnapshot", ok: true, statusCode: 200,
  result: {
    snapshotId: "s1", state: "COMPLETE", epochStart: 1, epochEnd: 1, scopeHash: "hash", nextCursor: null,
    elements: [{ uniqueId: "uid-1", documentKey: "DOCKEY-A", linkInstancePath: [], parameters: [] }],
    coverage: { expected: 1, read: 1, failed: 0, unsupported: 0 }, ...over,
  },
} satisfies BridgeResponse<"local.startSnapshot">);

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

function setup(startSnapshot?: PageProps["api"]["local"]["startSnapshot"]) {
  const baseApi = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: frame.rendererSessionId });
  const listOpenDocuments = vi.fn<PageProps["api"]["local"]["listOpenDocuments"]>(async () => ({
    ...frame, method: "local.listOpenDocuments", ok: true, statusCode: 200, result: { deviceId: "d", items: docs },
  }));
  const start = startSnapshot ?? vi.fn(async () => page());
  const project = new CurrentProjectStore();
  project.select({ projectId: "p1", code: "P", name: "P", timezone: "UTC" });
  const props: PageProps & ModelCheckTestSeams = {
    api: {
      ...baseApi,
      local: {
        ...baseApi.local, listOpenDocuments, startSnapshot: start,
        getSnapshotPage: vi.fn<PageProps["api"]["local"]["getSnapshotPage"]>(async () => ({ ...page(), method: "local.getSnapshotPage" })),
      },
    },
    events: fakeEvents(),
    bootstrap: {
      bridgeVersion: 1, specVersion: "2.2", rendererSessionId: frame.rendererSessionId,
      authState: "SIGNED_IN", userId: "u1", enabledMethods: ["local.localHandshake", "local.localContext"], agentState: "READY", agentBuildHash: null,
    },
    project,
    preferences: new PreferencesStore(),
    storage: { getItem: () => null, setItem: vi.fn() },
    deps: {
      clock: { setTimeout: () => 0, clearTimeout: () => undefined },
      visibility: { isVisible: () => true, subscribe: () => () => undefined },
      newIntentId: () => "intent",
      hashScope: () => "hash",
    },
  };
  return { props, project };
}
const render = (props: PageProps) => act(async () => root.render(<PageOutlet route="model-check" {...props} />));
const send = (c: RevitContext[]) => act(async () => emit?.(c));
const select = () => {
  const element = container.querySelector<HTMLSelectElement>("#model-check-model");
  if (element === null) throw new Error("Model selector is missing");
  return element;
};
const buttonByText = (t: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === t);
const snapshotButton = () => {
  const button = buttonByText("Chạy snapshot") ?? buttonByText("Đang đọc…");
  if (button === undefined) throw new Error("Snapshot button is missing");
  return button;
};
const click = (el: HTMLElement | undefined) => act(async () => {
  if (el === undefined) throw new Error("Expected a clickable element");
  el.click();
});
const pick = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select(), value);
    select().dispatchEvent(new Event("change", { bubbles: true }));
  });
const BANNER = "Kết quả kiểm tra cục bộ";

describe("ModelCheckPage rules section", () => {
  it("shows the Kiểm tra button without a result after a complete snapshot", async () => {
    await render(setup().props);
    await send([ctxA]);
    expect(buttonByText("Kiểm tra")).toBeUndefined();
    await click(snapshotButton());
    expect(buttonByText("Kiểm tra")).toBeDefined();
    expect(container.textContent).not.toContain(BANNER);
  });

  it("never auto-runs when a model is picked", async () => {
    await render(setup().props);
    await send([ctxA, ctxB]);
    await pick("0");
    expect(buttonByText("Kiểm tra")).toBeUndefined();
    expect(container.textContent).not.toContain(BANNER);
  });

  it("hides the button while a new snapshot is reading", async () => {
    const start = vi.fn().mockResolvedValueOnce(page()).mockResolvedValue(page({ state: "READING", nextCursor: "next" }));
    await render(setup(start).props);
    await send([ctxA]);
    await click(snapshotButton());
    await click(snapshotButton());
    expect(snapshotButton().disabled).toBe(true);
    const b = buttonByText("Kiểm tra");
    expect(b === undefined || b.disabled).toBe(true);
  });

  it("clears the result when another model is picked", async () => {
    await render(setup().props);
    await send([ctxA, ctxB]);
    await pick("0");
    await click(snapshotButton());
    await click(buttonByText("Kiểm tra"));
    expect(container.textContent).toContain(BANNER);
    await pick("1");
    expect(container.textContent).not.toContain(BANNER);
    expect(buttonByText("Kiểm tra")).toBeUndefined();
  });

  it("clears the result on a new snapshot and keeps it cleared once done", async () => {
    let finish!: (value: ReturnType<typeof page>) => void;
    const pending = new Promise<ReturnType<typeof page>>((resolve) => { finish = resolve; });
    const start = vi.fn().mockResolvedValueOnce(page()).mockReturnValueOnce(pending);
    await render(setup(start).props);
    await send([ctxA]);
    await click(snapshotButton());
    await click(buttonByText("Kiểm tra"));
    expect(container.textContent).toContain(BANNER);
    await click(snapshotButton());
    expect(snapshotButton().disabled).toBe(true);
    expect(container.textContent).not.toContain(BANNER);
    expect(buttonByText("Kiểm tra")).toBeUndefined();
    await act(async () => finish(page({ snapshotId: "s2" })));
    expect(snapshotButton().disabled).toBe(false);
    expect(container.textContent).not.toContain(BANNER);
    expect(buttonByText("Kiểm tra")).toBeDefined();
  });

  it("clears the result on a project change", async () => {
    const { props, project } = setup();
    await render(props);
    await send([ctxA]);
    await click(snapshotButton());
    await click(buttonByText("Kiểm tra"));
    expect(container.textContent).toContain(BANNER);
    await act(async () => project.select({ projectId: "p2", code: "Q", name: "Q", timezone: "UTC" }));
    expect(container.textContent).not.toContain(BANNER);
  });
});

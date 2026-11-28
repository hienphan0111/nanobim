// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeResponse } from "@mach-bim/desktop-preload";
import type { BridgeMethod, BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { ErrorFrame } from "@mach-bim/bridge-core";
import { ExpectedAdapterHashStore } from "../expected-adapter-hash.js";
import type { OpenDocumentsApi } from "./open-documents-controller.js";
import type { ProjectModelsApi } from "./project-models-controller.js";
import type { ProjectReferencesApi } from "./project-references-controller.js";
import { OpenDocumentsSection } from "./open-documents-section.js";
import { ModelTable, ProjectModelsView, modelStateTone } from "./project-models.js";
import { ProjectReferencesView, ReferenceTable, referenceStateTone } from "./project-references.js";
import type { RevitConnectionApi, RevitConnectionView } from "./revit-connection-controller.js";
import { RevitConnectionSection, RevitConnectionSignedOut, connectionBadge } from "./revit-connection.js";

type ModelItem = ComponentProps<typeof ModelTable>["items"][number];
type RefItem = ComponentProps<typeof ReferenceTable>["items"][number];
const P = "11111111-1111-4111-8111-111111111111";
const model: ModelItem = { id: "m1", projectId: P, documentKey: "k", displayName: "Tòa A", identityKind: "CLOUD", state: "MATCHED", revision: 4 };
const ref = (state: RefItem["state"]): RefItem => ({
  id: "r1", projectId: P, code: "C-1", title: "T", category: "bim", state, ownerId: "o", etag: "e", sourceRevisionId: "s", revision: 1,
});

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

describe("revit connection tones", () => {
  it("maps READY to green and RESTART_REVIT_REQUIRED to amber", () => {
    const result = (state: "READY" | "RESTART_REVIT_REQUIRED" | "NO_REVIT"): RevitConnectionView => ({
      kind: "RESULT", state, adapterBuildHash: null, processId: 1, checkedAt: "2026-11-28T00:00:00Z", contextCount: 0, stale: false,
    });
    expect(connectionBadge(result("READY")).tone).toBe("green");
    expect(connectionBadge(result("RESTART_REVIT_REQUIRED")).tone).toBe("amber");
    expect(connectionBadge({ kind: "CHECKING" }).tone).toBe("blue");
    expect(connectionBadge({ kind: "ERROR", errorKind: "AGENT_UNAVAILABLE" }).tone).toBe("red");
  });

  it.each([
    ["READY", "green", null],
    ["RESTART_REVIT_REQUIRED", "amber", ".note.amber"],
  ] as const)("renders %s as a .badge.%s", async (state, tone, note) => {
    const hash = "a".repeat(64);
    const result: BridgeResult<"local.localHandshake"> = {
      contractVersion: "2.1", deviceId: "d", state, contexts: [], capabilities: [], checkedAt: "2026-11-28T00:00:00Z",
      workerBuildHash: "b".repeat(64), expectedAdapterBuildHash: hash, adapterBuildHash: hash, adapterContractVersion: "2.1", processId: 1,
    };
    const store = new ExpectedAdapterHashStore();
    store.setDraft(hash);
    const api: RevitConnectionApi = {
      localHandshake: vi.fn<RevitConnectionApi["localHandshake"]>(async () => ok("local.localHandshake", result)),
      localContext: vi.fn<RevitConnectionApi["localContext"]>(async () => ok("local.localContext", result)),
    };
    await act(async () => root.render(
      <RevitConnectionSection api={api} bootstrap={{ agentState: "READY", agentBuildHash: "b".repeat(64) }} projectId={P} timezone="Asia/Ho_Chi_Minh" store={store} />,
    ));
    await act(async () => undefined);
    expect(container.querySelector(`section.panel h2 + .badge.${tone}`)).not.toBeNull();
    if (note !== null) expect(container.querySelector(note)).not.toBeNull();
  });

  it("renders the signed-out notice in a panel with an h2", async () => {
    await act(async () => root.render(<RevitConnectionSignedOut />));
    expect(container.querySelector("section.panel h2")).not.toBeNull();
    expect(container.querySelector(".note.amber")).not.toBeNull();
  });
});

describe("models and references markup", () => {
  it("renders models as a data table with status badges", () => {
    const html = renderToStaticMarkup(<ModelTable items={[model]} />);
    expect(html).toContain('<table class="data-table">');
    expect(html).toContain('class="badge green"');
    expect(modelStateTone("WHAT")).toBe("gray");
  });

  it("tones reference states", () => {
    const html = renderToStaticMarkup(<ReferenceTable items={[ref("IN_REVIEW")]} />);
    expect(html).toContain('<table class="data-table">');
    expect(html).toContain('class="badge amber"');
    expect(referenceStateTone("APPROVED_ACTIVE")).toBe("green");
    expect(referenceStateTone("ARCHIVED")).toBe("gray");
    expect(referenceStateTone("REJECTED")).toBe("red");
  });
});

const frame = { bridgeVersion: 1, requestId: P, rendererSessionId: P } as const;
const ok = <M extends BridgeMethod>(method: M, result: BridgeResult<M>): BridgeResponse<M> => ({ ...frame, method, ok: true, statusCode: 200, result });
const failed = (method: BridgeMethod): ErrorFrame => ({
  ...frame, method, ok: false, statusCode: 503, error: { code: "AGENT_UNAVAILABLE", message: "x", correlationId: P, retryable: true },
});
const flush = async () => { await act(async () => undefined); await act(async () => undefined); };

describe("lists: tables, empty states and errors", () => {
  type OpenDocument = BridgeResult<"local.listOpenDocuments">["items"][number];
  const doc: OpenDocument = { sessionId: P, revitMajor: 2025, documentKey: "k", identityKind: "CLOUD", displayName: "Tòa A", epoch: 3, active: true };
  const openDocs = (res: BridgeResponse<"local.listOpenDocuments">) =>
    vi.fn<OpenDocumentsApi["local"]["listOpenDocuments"]>(async () => res);
  const models = (res: BridgeResponse<"shared.listModels">) => vi.fn<ProjectModelsApi["shared"]["listModels"]>(async () => res);
  const noModels = ok("shared.listModels", { items: [], nextCursor: null });

  it("renders open documents as a data table, empty as .empty-state, errors as .note.red alert", async () => {
    const shared = { listModels: models(noModels), bindModel: vi.fn<OpenDocumentsApi["shared"]["bindModel"]>() };
    const render = async (key: string, res: BridgeResponse<"local.listOpenDocuments">) => {
      await act(async () => root.render(<OpenDocumentsSection key={key} api={{ local: { listOpenDocuments: openDocs(res) }, shared }} projectId={P} />));
      await flush();
    };
    await render("rows", ok("local.listOpenDocuments", { deviceId: P, items: [doc] }));
    expect(container.querySelector("table.data-table .badge.amber")).not.toBeNull();
    expect(container.querySelector("table.data-table button.button.small")).not.toBeNull();
    await render("empty", ok("local.listOpenDocuments", { deviceId: P, items: [] }));
    expect(container.querySelector(".empty-state")).not.toBeNull();
    await render("error", failed("local.listOpenDocuments"));
    expect(container.querySelector('.note.red[role="alert"]')).not.toBeNull();
  });

  it("renders empty and failed model lists", async () => {
    await act(async () => root.render(<ProjectModelsView api={{ shared: { listModels: models(noModels) } }} projectId={P} />));
    await flush();
    expect(container.querySelector("table.data-table")).not.toBeNull();
    expect(container.querySelector(".empty-state")).not.toBeNull();
    await act(async () => root.render(<ProjectModelsView key="error" api={{ shared: { listModels: models(failed("shared.listModels")) } }} projectId={P} />));
    await flush();
    expect(container.querySelector('.note.red[role="alert"]')).not.toBeNull();
    expect(container.querySelector(".empty-state")).toBeNull();
  });

  it("renders empty and failed reference lists", async () => {
    type Shared = ProjectReferencesApi["shared"];
    const api = (res: BridgeResponse<"shared.listReferences">): ProjectReferencesApi => ({
      shared: {
        listReferences: vi.fn<Shared["listReferences"]>(async () => res),
        createReference: vi.fn<Shared["createReference"]>(),
        approveReference: vi.fn<Shared["approveReference"]>(),
        archiveReference: vi.fn<Shared["archiveReference"]>(),
        listDocuments: vi.fn<Shared["listDocuments"]>(),
        listMembers: vi.fn<Shared["listMembers"]>(),
      },
    });
    await act(async () => root.render(<ProjectReferencesView api={api(ok("shared.listReferences", { items: [], nextCursor: null }))} projectId={P} />));
    await flush();
    expect(container.querySelector("table.data-table")).not.toBeNull();
    expect(container.querySelector(".empty-state")).not.toBeNull();
    await act(async () => root.render(<ProjectReferencesView key="error" api={api(failed("shared.listReferences"))} projectId={P} />));
    await flush();
    expect(container.querySelector('.note.red[role="alert"]')).not.toBeNull();
  });
});

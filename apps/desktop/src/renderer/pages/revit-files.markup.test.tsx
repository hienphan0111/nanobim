// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelTable, modelStateTone } from "./project-models.js";
import { ReferenceTable, referenceStateTone } from "./project-references.js";
import type { RevitConnectionView } from "./revit-connection-controller.js";
import { RevitConnectionSignedOut, connectionBadge } from "./revit-connection.js";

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

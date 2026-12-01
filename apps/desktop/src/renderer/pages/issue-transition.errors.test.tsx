// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueTransitionController } from "./issue-transition-controller.js";
import { IssueTransitionForm } from "./issue-transition.js";
import { issueTransitionMessages as m } from "./issue-transition-messages.js";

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

const REV = "123e4567-e89b-42d3-a456-426614174111";
async function setup(frame: unknown) {
  const transitionIssue = vi.fn().mockResolvedValue(frame);
  const detail = { ifMatch: () => ({ "If-Match": "e" }), applyIssue: vi.fn(), reload: vi.fn(async () => {}) };
  const evidenceApi = {
    assets: {
      pick: vi.fn().mockResolvedValue({ result: { cancelled: false, file: { handleId: "h", name: "a.png", mimeType: "image/png", sizeBytes: 100 } } }),
      upload: vi.fn().mockResolvedValue({ result: { uploadId: "u", sha256: "a".repeat(64), sizeBytes: 100 } }),
    },
    shared: { finalizeUpload: vi.fn().mockResolvedValue({ result: { state: "READY", sourceRevisionId: REV } }) },
  };
  const c = new IssueTransitionController({ shared: { transitionIssue } }, detail, "p", "i", undefined, undefined, undefined, { evidenceApi: evidenceApi as never });
  await act(async () => root.render(<IssueTransitionForm controller={c} issue={{ allowedActions: ["SUBMIT"] }} canSubmit hasEvidence />));
  const btn = (t: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === t)!;
  await act(async () => btn(m.actions.SUBMIT).click());
  c.edit({ note: "n" });
  await act(async () => { await c.attach(); });
  await act(async () => { await c.submit(); });
  return container.textContent ?? "";
}

describe("IssueTransitionForm server errors", () => {
  it("marks the image on a 422 at /evidenceRevisionIds/0", async () => {
    const text = await setup({ statusCode: 422, error: { code: "VALIDATION", fieldErrors: [{ path: "/evidenceRevisionIds/0", code: "bad" }] } });
    expect(text).toContain(m.attachmentError);
  });

  it("shows the Vietnamese permission message on a 403", async () => {
    const text = await setup({ statusCode: 403, error: { code: "FORBIDDEN_ROLE", message: "server text" } });
    expect(text).toContain(m.errors["issue.transition.forbidden"]);
    expect(text).not.toContain("server text");
  });
});

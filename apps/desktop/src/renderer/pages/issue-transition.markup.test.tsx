// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { IssueTransitionController } from "./issue-transition-controller.js";
import { IssueTransitionForm } from "./issue-transition.js";
import { issueTransitionMessages as m } from "./issue-transition-messages.js";

function render(allowedActions: string[]) {
  const detail = { ifMatch: () => ({ "If-Match": "e" }), applyIssue: vi.fn(), reload: vi.fn(async () => {}) };
  const c = new IssueTransitionController({ shared: { transitionIssue: vi.fn() } }, detail, "p", "i");
  return renderToStaticMarkup(<IssueTransitionForm controller={c} issue={{ allowedActions }} canSubmit />);
}

describe("IssueTransitionForm buttons", () => {
  it("renders only the allowed action", () => {
    const html = render(["START"]);
    expect(html).toContain(m.actions.START);
    for (const a of ["TRIAGE", "SUBMIT", "VERIFY_CLOSE", "REOPEN", "REASSIGN"] as const) expect(html).not.toContain(m.actions[a]);
  });

  it("renders nothing when no action is allowed", () => {
    expect(render([])).toBe("");
  });
});

// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { IssueTransitionController } from "./issue-transition-controller.js";
import { IssueTransitionForm } from "./issue-transition.js";
import { issueTransitionMessages as m } from "./issue-transition-messages.js";
import { MemberDirectory } from "./member-directory.js";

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

describe("IssueTransitionForm REASSIGN picker", () => {
  const P = "11111111-1111-4111-8111-111111111111";
  const CURRENT = "33333333-3333-4333-8333-333333333333";
  const OTHER = "44444444-4444-4444-8444-444444444444";

  it("lists assignable members except the current assignee", async () => {
    const listMembers = vi.fn().mockResolvedValue({ result: { items: [
      { userId: CURRENT, displayName: "An", roles: ["ENGINEER"], active: true },
      { userId: OTHER, displayName: "Bình", roles: ["ENGINEER"], active: true },
    ], nextCursor: null } });
    const directory = new MemberDirectory({ shared: { listMembers } }, CURRENT);
    await directory.load(P);
    const detail = { ifMatch: () => ({ "If-Match": "e" }), applyIssue: vi.fn(), reload: vi.fn(async () => {}) };
    const c = new IssueTransitionController({ shared: { transitionIssue: vi.fn() } }, detail, P, "i");
    c.choose("REASSIGN");
    const html = renderToStaticMarkup(
      <IssueTransitionForm controller={c} issue={{ allowedActions: ["REASSIGN"], assigneeId: CURRENT }} directory={directory} canSubmit />,
    );
    expect(html).toContain(`value="${OTHER}"`);
    expect(html).toContain("Bình");
    expect(html).not.toContain(`value="${CURRENT}"`);
    expect(html).not.toContain(">An<");
  });
});

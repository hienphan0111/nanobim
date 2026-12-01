// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueDetailPanel } from "./issue-detail.js";
import { issueDetailMessages as m } from "./issue-detail-messages.js";
import { focusErrorMessage } from "./focus-messages.js";
import type { ServerFocusApi } from "./focus-controller.js";
import type { RevitContext } from "./revit-connection-controller.js";

const P = "p1";
const V = "00000000-0000-4000-8000-0000000000d1";
const B = "00000000-0000-4000-8000-000000000001";
const ctx = (over: Partial<RevitContext> = {}): RevitContext => ({
  bindingId: B, sessionId: "00000000-0000-4000-8000-000000000002", documentKey: "d1", epoch: 1, revitBuild: "25.0", ...over,
});
const issue = (id: string, over: Record<string, unknown> = {}) => ({
  id, projectId: P, revision: 1, status: "OPEN", title: "t", assigneeId: "u",
  source: { kind: "MODEL", bindingId: B }, viewpointId: V, createdAt: "2026-10-18T23:30:00Z", ...over,
});
const applied = (n = 2, warnings: string[] = []) => ({
  result: { operationId: "00000000-0000-4000-8000-000000000010", state: "APPLIED", actualContext: ctx(), actualViewUniqueId: "v1", selectedUniqueIds: Array.from({ length: n }, (_, i) => `u${i}`), warnings },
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

function setup(opts: { getIssue?: ReturnType<typeof vi.fn>; focus?: ReturnType<typeof vi.fn<ServerFocusApi["focusServerViewpoint"]>> } = {}) {
  const focusServerViewpoint = opts.focus ?? vi.fn<ServerFocusApi["focusServerViewpoint"]>();
  if (opts.focus === undefined) focusServerViewpoint.mockResolvedValue(applied() as never);
  const getIssue = opts.getIssue ?? vi.fn().mockImplementation(async ({ path: { issueId } }: { path: { issueId: string } }) => ({ result: issue(issueId), etag: '"1"' }));
  const api = {
    shared: { getIssue, transitionIssue: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) },
    assets: { getViewpointImage: vi.fn().mockResolvedValue({ result: { imageUrl: "app://x" } }) },
  };
  const render = (issueId: string, contexts: RevitContext[], enabled = true) => act(async () => root.render(
    <IssueDetailPanel
      api={api as never} projectId={P} issueId={issueId} timezone="UTC" onClose={() => {}}
      contexts={contexts} focusApi={enabled ? { focusServerViewpoint } : undefined}
    />,
  ));
  return { render, focusServerViewpoint, getIssue };
}
const btn = () => container.querySelector<HTMLButtonElement>(`button[aria-label="${m.focusLabel}"]`);
const live = () => container.querySelectorAll('[role="status"]')[container.querySelectorAll('[role="status"]').length - 1]!;
const press = () => act(async () => { btn()!.click(); });

describe("IssueDetailPanel focus button", () => {
  it("is shown for MODEL + viewpoint + enabled", async () => {
    await setup().render("i1", [ctx()]);
    expect(btn()?.textContent).toBe(m.focusButton);
  });

  it.each([
    ["DOCUMENT source", { source: { kind: "DOCUMENT" } }],
    ["no viewpointId", { viewpointId: undefined }],
  ])("is hidden for %s", async (_n, over) => {
    const s = setup({ getIssue: vi.fn().mockResolvedValue({ result: issue("i1", over), etag: '"1"' }) });
    await s.render("i1", [ctx()]);
    expect(btn()).toBeNull();
  });

  it("is hidden when the method is not advertised", async () => {
    await setup().render("i1", [ctx()], false);
    expect(btn()).toBeNull();
  });

  it("passes the first context with the issue bindingId verbatim", async () => {
    const s = setup();
    const first = ctx({ sessionId: "00000000-0000-4000-8000-0000000000a1" });
    await s.render("i1", [ctx({ bindingId: "other" }), first, ctx({ sessionId: "00000000-0000-4000-8000-0000000000b1" })]);
    await press();
    expect(s.focusServerViewpoint).toHaveBeenCalledTimes(1);
    expect(s.focusServerViewpoint).toHaveBeenCalledWith({ projectId: P, viewpointId: V, expectedContext: first });
    expect(live().textContent).toBe("Đã mở view trong Revit, chọn 2 phần tử.");
  });

  it("shows the mismatch text without a bridge call when no context matches", async () => {
    const s = setup();
    await s.render("i1", [ctx({ bindingId: "other" })]);
    await press();
    expect(s.focusServerViewpoint).not.toHaveBeenCalled();
    expect(live().textContent).toBe("Mở model của issue này trong Revit rồi thử lại.");
  });

  it("is disabled and reads Đang mở… while busy", async () => {
    let resolve!: (v: unknown) => void;
    const s = setup({ focus: vi.fn().mockReturnValue(new Promise((r) => { resolve = r; })) });
    await s.render("i1", [ctx()]);
    await press();
    expect(btn()!.disabled).toBe(true);
    expect(btn()!.textContent).toBe("Đang mở…");
    await press();
    expect(s.focusServerViewpoint).toHaveBeenCalledTimes(1);
    await act(async () => resolve(applied()));
    expect(btn()!.disabled).toBe(false);
  });

  it("adds the warning line for MODEL_CHANGED_SINCE_CAPTURE", async () => {
    const s = setup({ focus: vi.fn().mockResolvedValue(applied(3, ["MODEL_CHANGED_SINCE_CAPTURE"])) });
    await s.render("i1", [ctx()]);
    await press();
    expect(live().textContent).toContain("Đã mở view trong Revit, chọn 3 phần tử.");
    expect(live().textContent).toContain("Model có thể đã thay đổi từ lúc chụp; kiểm tra lại vị trí.");
  });

  it.each(["NOT_FOUND", "SCOPE_UNSUPPORTED", "CONTEXT_MISMATCH", "SNAPSHOT_STALE", "REVIT_BUSY", "DEADLINE_EXCEEDED", "FOCUS_FAILED"])(
    "shows the message for %s",
    async (code) => {
      const s = setup({ focus: vi.fn().mockResolvedValue({ statusCode: 409, error: { code } }) });
      await s.render("i1", [ctx()]);
      await press();
      expect(live().textContent).toBe(focusErrorMessage(code, "issue"));
      expect(live().textContent).not.toBe("");
    },
  );

  it("announces the result exactly once", async () => {
    const s = setup();
    await s.render("i1", [ctx()]);
    await press();
    const text = live().textContent!;
    expect(container.textContent!.split(text).length - 1).toBe(1);
    expect(live().querySelectorAll("p").length).toBe(1);
  });

  it("resets on another issue and drops the late reply", async () => {
    let resolve!: (v: unknown) => void;
    const s = setup({ focus: vi.fn().mockReturnValue(new Promise((r) => { resolve = r; })) });
    await s.render("i1", [ctx()]);
    await press();
    await s.render("i2", [ctx()]);
    await act(async () => resolve(applied()));
    expect(live().textContent).toBe("");
    expect(btn()!.disabled).toBe(false);
  });

  it.each([
    ["sessionId", [ctx({ sessionId: "00000000-0000-4000-8000-000000000003" })]],
    ["epoch", [ctx({ epoch: 2 })]],
    ["documentKey", [ctx({ documentKey: "d2" })]],
    ["disappearing", []],
  ])("resets when the context changes (%s)", async (_n, next) => {
    const s = setup();
    await s.render("i1", [ctx()]);
    await press();
    expect(live().textContent).not.toBe("");
    await s.render("i1", next);
    expect(live().textContent).toBe("");
  });

  it("keeps the result when the context is unchanged", async () => {
    const s = setup();
    await s.render("i1", [ctx()]);
    await press();
    await s.render("i1", [ctx()]);
    expect(live().textContent).not.toBe("");
  });

  it("never calls the bridge when the image is clicked", async () => {
    const s = setup();
    await s.render("i1", [ctx()]);
    await act(async () => { container.querySelector("img")!.click(); });
    expect(s.focusServerViewpoint).not.toHaveBeenCalled();
  });
});

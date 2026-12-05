// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueDetailPanel } from "./issue-detail.js";
import { issueDetailMessages as m } from "./issue-detail-messages.js";

const P = "p1";
const V = "00000000-0000-4000-8000-0000000000d1";
const URL1 = "app://mach-bim/__viewpoint-image/00000000-0000-4000-8000-0000000000d1";
const issue = (id: string, viewpointId?: string) => ({
  id, projectId: P, revision: 1, status: "OPEN", title: "t", assigneeId: "u",
  source: { kind: "MODEL" }, createdAt: "2026-10-18T23:30:00Z", ...(viewpointId === undefined ? {} : { viewpointId }),
});
const notReady = { statusCode: 409, error: { code: "SOURCE_NOT_READY" } };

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

function setup(getIssue: ReturnType<typeof vi.fn>, getViewpointImage: ReturnType<typeof vi.fn>) {
  const api = { shared: { getIssue, transitionIssue: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) }, assets: { getViewpointImage, getIssueEvidenceImage: vi.fn() } };
  const render = (issueId: string) => act(async () => root.render(
    <IssueDetailPanel api={api as never} projectId={P} issueId={issueId} timezone="UTC" onClose={() => {}} />,
  ));
  return render;
}
const reloadButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent === m.imageReload);
const status = () => container.querySelector('[role="status"]');

describe("IssueDetailPanel viewpoint image", () => {
  it("renders the app:// image with its alt", async () => {
    const getViewpointImage = vi.fn().mockResolvedValue({ result: { imageUrl: URL1 } });
    await setup(vi.fn().mockResolvedValue({ result: issue("i1", V), etag: '"1"' }), getViewpointImage)("i1");
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(URL1);
    expect(img.getAttribute("alt")).toBe(m.imageAlt);
    expect(getViewpointImage).toHaveBeenCalledWith({ projectId: P, viewpointId: V });
  });

  it("renders no image and makes no call without viewpointId", async () => {
    const getViewpointImage = vi.fn();
    await setup(vi.fn().mockResolvedValue({ result: issue("i1"), etag: '"1"' }), getViewpointImage)("i1");
    expect(container.querySelector("img")).toBeNull();
    expect(getViewpointImage).not.toHaveBeenCalled();
  });

  it("shows not-ready text and retries via the button", async () => {
    const getViewpointImage = vi.fn().mockResolvedValueOnce(notReady).mockResolvedValueOnce({ result: { imageUrl: URL1 } });
    await setup(vi.fn().mockResolvedValue({ result: issue("i1", V), etag: '"1"' }), getViewpointImage)("i1");
    expect(container.textContent).toContain(m.imageNotReady);
    expect(container.querySelector("img")).toBeNull();
    await act(async () => reloadButton()!.click());
    expect(getViewpointImage).toHaveBeenCalledTimes(2);
    expect(container.querySelector("img")!.getAttribute("src")).toBe(URL1);
    expect(container.textContent).not.toContain(m.imageNotReady);
  });

  it("shows the generic error for other errors", async () => {
    const getViewpointImage = vi.fn().mockResolvedValue({ statusCode: 404, error: { code: "NOT_FOUND" } });
    await setup(vi.fn().mockResolvedValue({ result: issue("i1", V), etag: '"1"' }), getViewpointImage)("i1");
    expect(container.textContent).toContain(m.imageError);
    expect(reloadButton()).toBeUndefined();
  });

  it("announces each state once in a single status region", async () => {
    const getViewpointImage = vi.fn().mockResolvedValue(notReady);
    await setup(vi.fn().mockResolvedValue({ result: issue("i1", V), etag: '"1"' }), getViewpointImage)("i1");
    expect(container.querySelectorAll('[role="status"]').length).toBe(1);
    expect(status()!.textContent).toBe(m.imageNotReady);
    expect(container.textContent!.split(m.imageNotReady).length - 1).toBe(1);
  });

  it("drops a late image reply after switching issue", async () => {
    let resolveFirst!: (v: unknown) => void;
    const getViewpointImage = vi.fn()
      .mockReturnValueOnce(new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce({ result: { imageUrl: "app://mach-bim/__viewpoint-image/second" } });
    const V2 = "00000000-0000-4000-8000-0000000000d2";
    const getIssue = vi.fn().mockImplementation(async ({ path }) => ({ result: issue(path.issueId, path.issueId === "i1" ? V : V2), etag: '"1"' }));
    const render = setup(getIssue, getViewpointImage);
    await render("i1");
    await render("i2");
    await act(async () => resolveFirst({ result: { imageUrl: URL1 } }));
    expect(container.querySelector("img")!.getAttribute("src")).toBe("app://mach-bim/__viewpoint-image/second");
  });
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueDetailPanel } from "./issue-detail.js";
import { issueFindingStatusMessages as fm } from "./issue-finding-status-messages.js";

const P = "p1";
const issue = (id: string, findingId: string | null) => ({
  id, projectId: P, revision: 1, status: "OPEN", title: "t", assigneeId: "u",
  source: { kind: "MODEL" }, createdAt: "2026-10-18T23:30:00Z", findingId,
});
const base = (issueId: string) => ({ issueId, findingId: "f1", originRunId: "r0", ruleId: "R", ruleVersion: 1, elementUniqueId: "e" });
const latest = (result: string, state = "SUCCEEDED") => ({
  ...base("i1"),
  latest: { runId: "r1", state, completedAt: "2026-11-01T01:00:00Z", result, ...(result === "STILL_FAILING" ? { actual: 5, expected: 10 } : {}) },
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

function setup(getIssue: ReturnType<typeof vi.fn>, getIssueFindingStatus: ReturnType<typeof vi.fn>) {
  const api = { shared: { getIssue, getIssueFindingStatus, transitionIssue: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }), updateIssue: vi.fn() }, assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() } };
  return (issueId: string) => act(async () => root.render(
    <IssueDetailPanel api={api as never} projectId={P} issueId={issueId} timezone="UTC" onClose={() => {}} />,
  ));
}
const withFinding = (id = "i1") => vi.fn().mockResolvedValue({ result: issue(id, "f1"), etag: '"1"' });
const text = () => container.textContent ?? "";
const reloadBtn = () => [...container.querySelectorAll("button")].find((b) => b.textContent === fm.reload);

describe("issue detail finding status", () => {
  it("shows no panel and makes no call without findingId", async () => {
    const get = vi.fn();
    await setup(vi.fn().mockResolvedValue({ result: issue("i1", null), etag: '"1"' }), get)("i1");
    expect(get).not.toHaveBeenCalled();
    expect(text()).not.toContain(fm.title);
  });

  it("renders each outcome and never claims a fix", async () => {
    const cases: [unknown, string[]][] = [
      [{ ...base("i1"), latest: null }, [fm.noLatest]],
      [latest("STILL_FAILING"), [fm.stillFailing, "r1", "5", "10"]],
      [latest("NOT_FOUND"), [fm.notFound, fm.notFoundNote]],
      [latest("NOT_EVALUATED"), [fm.notEvaluated, fm.notEvaluatedNote]],
      [latest("NOT_FOUND", "PARTIAL"), [fm.notEvaluated]],
      [latest("STILL_FAILING", "PARTIAL"), [fm.stillFailing, "5", "10"]],
    ];
    for (const [result, expected] of cases) {
      await act(async () => root.unmount());
      root = createRoot(container);
      await setup(withFinding(), vi.fn().mockResolvedValue({ result }))("i1");
      expect(text()).toContain(fm.title);
      for (const e of expected) expect(text()).toContain(e);
      expect(text().toLowerCase()).not.toContain("đã sửa");
      expect(text().toLowerCase()).not.toContain("đã khắc phục");
    }
  });

  it("partial NOT_FOUND is not shown as not found", async () => {
    await setup(withFinding(), vi.fn().mockResolvedValue({ result: latest("NOT_FOUND", "PARTIAL") }))("i1");
    expect(text()).not.toContain(fm.notFound);
  });

  it("hides the panel on 404", async () => {
    await setup(withFinding(), vi.fn().mockResolvedValue({ statusCode: 404, error: { code: "NOT_FOUND" } }))("i1");
    expect(text()).not.toContain(fm.title);
  });

  it("shows a retryable failure and reloads", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ statusCode: 500, error: { code: "BOOM" } })
      .mockResolvedValueOnce({ result: latest("STILL_FAILING") });
    await setup(withFinding(), get)("i1");
    expect(text()).toContain(fm.loadFailed);
    await act(async () => reloadBtn()!.click());
    expect(get).toHaveBeenCalledTimes(2);
    expect(text()).toContain(fm.stillFailing);
  });

  it("shows only the new issue's result after switching while pending", async () => {
    let first!: (v: unknown) => void;
    const get = vi.fn()
      .mockReturnValueOnce(new Promise((r) => { first = r; }))
      .mockResolvedValueOnce({ result: { ...latest("NOT_EVALUATED"), issueId: "i2" } });
    const getIssue = vi.fn().mockImplementation(({ path }: { path: { issueId: string } }) =>
      Promise.resolve({ result: issue(path.issueId, "f1"), etag: '"1"' }));
    const render = setup(getIssue, get);
    await render("i1");
    await render("i2");
    await act(async () => first({ result: latest("STILL_FAILING") }));
    expect(text()).toContain(fm.notEvaluated);
    expect(text()).not.toContain(fm.stillFailing);
  });
});

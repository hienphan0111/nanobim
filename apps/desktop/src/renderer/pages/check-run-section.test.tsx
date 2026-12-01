// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckRunSection, type CheckRunSectionProps } from "./check-run-section.js";
import { pendingIssueOpen } from "./pending-issue-open.js";
import type { CheckRun, CheckSnapshot } from "./check-run-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const J = "22222222-2222-4222-8222-222222222222";
const J2 = "33333333-3333-4333-8333-333333333333";
const S = "44444444-4444-4444-8444-444444444444";
const base = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const ok = (result: unknown, etag?: string): never => ({ ...base, method: "m", ok: true, statusCode: 200, result, ...(etag ? { etag } : {}) }) as never;
const job = (state: string, id = J) => ({ jobId: id, state, progress: 0.4, correlationId: "55555555-5555-4555-8555-555555555555" });
const run = (state: string, id = J, over: Partial<CheckRun> = {}): CheckRun => ({
  id, snapshotId: S, rulesetVersionId: "rv", scopeHash: "h", state: state as CheckRun["state"],
  createdAt: "2026-11-28T00:00:00Z", createdBy: "u", completedAt: null,
  coverage: { elements: { expected: 7, read: 7, unsupported: 0, failed: 0 }, rules: { rules: 1, evaluatedRows: 1, notEvaluatedRows: 0 } },
  ruleSummaries: [{ ruleVersionId: "v", ruleId: "r", title: "Rule one", severity: "LOW", pass: 1, fail: 0, notApplicable: 0, notEvaluated: 0 }],
  findingCount: 0, ...over,
});
const finding = (id: string, over: Record<string, unknown> = {}) => ({
  id, runId: J, ruleVersionId: "v", ruleId: "R1", status: "FAIL", severity: "LOW", elementUniqueId: `uid-${id}`,
  actual: "bad", expected: "REQUIRED", evidenceRevisionIds: [], issueId: null, ...over,
});
const snapshot = { id: S, scope: { kind: "ALL_MODEL", elementRefs: [], includeLinks: false, scopeHash: "h" } } as unknown as CheckSnapshot;
const ruleset = { id: "rv", rulesetId: "rs", version: 3, title: "Baseline", source: "SYSTEM_BASELINE", rules: [] };

function makeApi() {
  const shared = {
    startCheck: vi.fn(async (..._a: unknown[]) => ok(job("QUEUED"))),
    getJob: vi.fn(async (..._a: unknown[]) => ok(job("RUNNING"), "etag-1")),
    cancelJob: vi.fn(async (..._a: unknown[]) => ok(job("CANCEL_REQUESTED"), "etag-2")),
    getCheckRun: vi.fn(async (..._a: unknown[]) => ok(run("SUCCEEDED"))),
    listCheckRuns: vi.fn(async (..._a: unknown[]) => ok({ items: [], nextCursor: null })),
    listFindings: vi.fn(async (..._a: unknown[]) => ok({ items: [], nextCursor: null })),
    listRulesetVersions: vi.fn(async (..._a: unknown[]) => ok({ items: [ruleset], nextCursor: null })),
  };
  return shared;
}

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

async function mount(shared: ReturnType<typeof makeApi>, over: Partial<CheckRunSectionProps> = {}) {
  const props = {
    api: { shared } as unknown as CheckRunSectionProps["api"],
    projectId: P, timezone: "UTC", snapshot, startEnabled: true, resumeEnabled: true, rulesetEnabled: true, modelKey: "m1", userId: null, ...over,
  };
  await act(async () => root.render(<CheckRunSection {...props} />));
  await act(async () => undefined);
  return props;
}
const text = () => container.textContent ?? "";
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label);

describe("CheckRunSection", () => {
  it("shows the ruleset summary and enables start only with a snapshot", async () => {
    await mount(makeApi(), { snapshot: null });
    expect(text()).toContain("Baseline (phiên bản 3)");
    expect(button("Kiểm tra trên server")!.disabled).toBe(true);
  });

  it("is disabled when startCheck is disabled", async () => {
    await mount(makeApi(), { startEnabled: false });
    expect(button("Kiểm tra trên server")!.disabled).toBe(true);
  });

  it("starts a check with the first ruleset version", async () => {
    const shared = makeApi();
    await mount(shared);
    expect(button("Kiểm tra trên server")!.disabled).toBe(false);
    await act(async () => button("Kiểm tra trên server")!.click());
    expect(shared.startCheck).toHaveBeenCalledTimes(1);
    expect((shared.startCheck.mock.calls[0]![0] as { body: { rulesetVersionId: string } }).body.rulesetVersionId).toBe("rv");
    expect(button("Hủy")).toBeDefined();
  });

  it("selects the started run in the run selector instead of an older listed run", async () => {
    const shared = makeApi();
    shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED", J2)], nextCursor: null }));
    await mount(shared);
    await act(async () => button("Kiểm tra trên server")!.click());
    const select = container.querySelector<HTMLSelectElement>("#check-run-select")!;
    expect(select.value).toBe(J);
    expect(select.selectedOptions[0]!.textContent).toBe("Lần kiểm tra hiện tại");
  });

  it("resumes a running run on mount without a second startCheck", async () => {
    const shared = makeApi();
    shared.listCheckRuns.mockResolvedValue(ok({ items: [run("RUNNING")], nextCursor: null }));
    await mount(shared);
    expect(shared.startCheck).not.toHaveBeenCalled();
    expect(text()).toContain("Đang kiểm tra");
    expect(button("Hủy")).toBeDefined();
    expect(button("Kiểm tra trên server")!.disabled).toBe(true);
  });

  it("PARTIAL shows the banner and never 0 lỗi", async () => {
    const shared = makeApi();
    shared.listCheckRuns.mockResolvedValue(ok({ items: [run("PARTIAL")], nextCursor: null }));
    await mount(shared);
    expect(text()).toContain("Kết quả chưa đầy đủ — đây không phải lần quét hoàn chỉnh");
    expect(text()).not.toContain("0 lỗi");
  });

  it.each([["FAILED", "Lần kiểm tra thất bại"], ["CANCELLED", "Lần kiểm tra đã bị hủy"]])("%s shows its banner", async (state, banner) => {
    const shared = makeApi();
    shared.listCheckRuns.mockResolvedValue(ok({ items: [run(state, J, { coverage: null, ruleSummaries: null })], nextCursor: null }));
    await mount(shared);
    expect(text()).toContain(banner);
    expect(text()).not.toContain("0 lỗi");
  });

  it("SUCCEEDED without failures shows coverage, summary and 0 lỗi", async () => {
    const shared = makeApi();
    shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED")], nextCursor: null }));
    await mount(shared);
    expect(text()).toContain("Đã đọc 7/7 phần tử");
    expect(text()).toContain("Rule one");
    expect(text()).toContain("0 lỗi");
  });

  it("renders null actual as — with the PARAMETER_ABSENT reason", async () => {
    const shared = makeApi();
    shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED", J, { findingCount: 1 })], nextCursor: null }));
    shared.listFindings.mockResolvedValue(ok({ items: [finding("f1", { actual: null, reason: "PARAMETER_ABSENT" })], nextCursor: null }));
    await mount(shared);
    const cells = [...container.querySelectorAll("tbody tr")].pop()!.querySelectorAll("td");
    expect(cells[2]!.textContent).toBe("—");
    expect(cells[4]!.textContent).not.toBe("");
    expect(text()).not.toContain("0 lỗi");
  });

  it("renders issue link with status badge, opens it, and absent marker without issue", async () => {
    const shared = makeApi();
    shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED", J, { findingCount: 3 })], nextCursor: null }));
    shared.listFindings.mockResolvedValue(ok({
      items: [finding("f1", { issueId: "iss-1", issueStatus: "CLOSED" }), finding("f2"), finding("f3", { issueId: "iss-3" })],
      nextCursor: null,
    }));
    await mount(shared);
    const rows = [...container.querySelectorAll("tbody tr")].slice(-3);
    const cell = (i: number) => rows[i]!.querySelectorAll("td")[6]!;
    const link = cell(0).querySelector("a")!;
    expect(link.getAttribute("href")).toBe("#/issues");
    expect(link.getAttribute("aria-label")).toBe("Mở issue iss-1");
    expect(cell(0).textContent).toContain("iss-1");
    expect(cell(0).textContent).toContain("Đã đóng");
    expect(cell(1).textContent).toContain("—");
    expect(cell(2).querySelector("a")).not.toBeNull();
    expect(cell(2).querySelector(".badge")).toBeNull();
    window.location.hash = "";
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    expect(window.location.hash).toBe("#/issues");
    expect(pendingIssueOpen.take()).toBe("iss-1");
  });

  it("pages findings with Tải thêm and reloads on status filter", async () => {
    const shared = makeApi();
    shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED", J, { findingCount: 2 })], nextCursor: null }));
    shared.listFindings.mockResolvedValueOnce(ok({ items: [finding("f1")], nextCursor: "c1" }));
    await mount(shared);
    expect(button("Tải thêm")).toBeDefined();
    shared.listFindings.mockResolvedValueOnce(ok({ items: [finding("f2")], nextCursor: null }));
    await act(async () => button("Tải thêm")!.click());
    expect(container.querySelectorAll("tbody tr").length).toBeGreaterThanOrEqual(2);
    expect(text()).toContain("uid-f1");
    expect(text()).toContain("uid-f2");
    expect(button("Tải thêm")).toBeUndefined();

    shared.listFindings.mockResolvedValueOnce(ok({ items: [finding("f3")], nextCursor: null }));
    const select = container.querySelector<HTMLSelectElement>("#check-run-status")!;
    await act(async () => {
      select.value = "FAIL";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const last = shared.listFindings.mock.calls.at(-1)![0] as { query: { status?: string; cursor?: string } };
    expect(last.query.status).toBe("FAIL");
    expect(last.query.cursor).toBeUndefined();
    expect(text()).toContain("uid-f3");
    expect(text()).not.toContain("uid-f1");
  });

  it("selecting an older run shows its results", async () => {
    const shared = makeApi();
    shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED", J), run("PARTIAL", J2)], nextCursor: null }));
    await mount(shared);
    expect(text()).not.toContain("Kết quả chưa đầy đủ — đây");
    const select = container.querySelector<HTMLSelectElement>("#check-run-select")!;
    await act(async () => {
      select.value = J2;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(text()).toContain("Kết quả chưa đầy đủ — đây không phải lần quét hoàn chỉnh");
  });

  it("resets and resumes again when the model changes", async () => {
    const shared = makeApi();
    const props = await mount(shared);
    const before = shared.listCheckRuns.mock.calls.length;
    await act(async () => root.render(<CheckRunSection {...props} modelKey="m2" />));
    await act(async () => undefined);
    expect(shared.listCheckRuns.mock.calls.length).toBeGreaterThan(before);
  });
});

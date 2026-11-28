import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckRunController, type CheckRun, type CheckRunApi, type CheckSnapshot } from "./check-run-controller";

const P = "11111111-1111-4111-8111-111111111111";
const J = "22222222-2222-4222-8222-222222222222";
const J2 = "33333333-3333-4333-8333-333333333333";
const S = "44444444-4444-4444-8444-444444444444";
const base = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;

const ok = (result: unknown, etag?: string): never =>
  ({ ...base, method: "m", ok: true, statusCode: 200, result, ...(etag ? { etag } : {}) }) as never;
const err = (statusCode: number, code: string): never =>
  ({ ...base, method: "m", ok: false, statusCode, error: { code, message: "x", correlationId: "c", retryable: false } }) as never;

const job = (state: string, id = J) => ({ jobId: id, state, progress: state === "SUCCEEDED" ? 1 : 0.2, correlationId: "55555555-5555-4555-8555-555555555555" });
const run = (state: string, id = J, over: Partial<CheckRun> = {}): CheckRun => ({
  id, snapshotId: S, rulesetVersionId: "rv", scopeHash: "h", state: state as CheckRun["state"],
  createdAt: "2026-11-28T00:00:00Z", createdBy: "u", completedAt: null,
  coverage: { elements: { expected: 1, read: 1, unsupported: 0, failed: 0 }, rules: { rules: 1, evaluatedRows: 1, notEvaluatedRows: 0 } },
  ruleSummaries: [{ ruleVersionId: "v", ruleId: "r", title: "t", severity: "LOW", pass: 1, fail: 0, notApplicable: 0, notEvaluated: 0 }],
  findingCount: 1, ...over,
});
const finding = (id: string, status = "PASS") => ({
  id, runId: J, ruleVersionId: "v", status, severity: "LOW", actual: null, expected: "REQUIRED", evidenceRevisionIds: [], issueId: null,
});
const snapshot = { id: S, scope: { kind: "ALL_MODEL", elementRefs: [], includeLinks: false, scopeHash: "h" } } as unknown as CheckSnapshot;

function setup() {
  const shared = {
    startCheck: vi.fn(async (..._a: unknown[]) => ok(job("QUEUED"))),
    getJob: vi.fn(async (..._a: unknown[]) => ok(job("RUNNING"), "etag-1")),
    cancelJob: vi.fn(async (..._a: unknown[]) => ok(job("CANCEL_REQUESTED"), "etag-2")),
    getCheckRun: vi.fn(async (..._a: unknown[]) => ok(run("SUCCEEDED"))),
    listCheckRuns: vi.fn(async (..._a: unknown[]) => ok({ items: [], nextCursor: null })),
    listFindings: vi.fn(async (..._a: unknown[]) => ok({ items: [finding("f1")], nextCursor: null })),
  };
  let n = 0;
  const c = new CheckRunController({ api: { shared } as unknown as CheckRunApi, projectId: P, newIntentId: () => `i${++n}` });
  return { c, shared };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("CheckRunController", () => {
  it("starts with the contract body and no idempotency key, ignoring a second start", async () => {
    const s = setup();
    await Promise.all([s.c.start(snapshot, "rv"), s.c.start(snapshot, "rv")]);
    await s.c.start(snapshot, "rv");
    expect(s.shared.startCheck).toHaveBeenCalledTimes(1);
    const [req, opts] = s.shared.startCheck.mock.calls[0]!;
    expect(req).toEqual({ path: { projectId: P }, header: {}, body: { kind: "MODEL", snapshotId: S, scope: snapshot.scope, rulesetVersionId: "rv" } });
    expect(JSON.stringify(req)).not.toContain("Idempotency-Key");
    expect(opts).toEqual({ intentId: "i1" });
  });

  it("polls with backoff 1000 → 5000 ms", async () => {
    const s = setup();
    await s.c.start(snapshot, "rv");
    const times: number[] = [];
    s.shared.getJob.mockImplementation(async () => { times.push(Date.now()); return ok(job("RUNNING"), "e"); });
    const t0 = Date.now();
    await vi.advanceTimersByTimeAsync(20_000);
    const gaps = times.map((t, i) => t - (i === 0 ? t0 : times[i - 1]!));
    expect(gaps).toEqual([1000, 2000, 4000, 5000, 5000]);
  });

  it("loads the run and findings on a terminal job", async () => {
    const s = setup();
    await s.c.start(snapshot, "rv");
    s.shared.getJob.mockResolvedValue(ok(job("SUCCEEDED"), "e"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.shared.getCheckRun).toHaveBeenCalledWith({ path: { projectId: P, runId: J } });
    const st = s.c.getState();
    expect(st.jobState).toBe("SUCCEEDED");
    expect(st.findings.map((f) => f.id)).toEqual(["f1"]);
    expect(st.zeroFailures).toBe(true);
    expect(s.shared.getJob).toHaveBeenCalledTimes(1);
  });

  it.each(["PARTIAL", "CANCELLED", "FAILED"])("%s never sets zeroFailures", async (state) => {
    const s = setup();
    s.shared.listCheckRuns.mockResolvedValue(ok({ items: [run(state)], nextCursor: null }));
    await s.c.resume();
    expect(s.c.getState().jobState).toBe(state);
    expect(s.c.getState().zeroFailures).toBe(false);
    expect(s.c.getState().banner).not.toBeNull();
  });

  it("SUCCEEDED with NOT_EVALUATED findings is not zeroFailures", async () => {
    const s = setup();
    s.shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED")], nextCursor: null }));
    s.shared.listFindings.mockResolvedValue(ok({ items: [finding("f", "NOT_EVALUATED")], nextCursor: null }));
    await s.c.resume();
    expect(s.c.getState().zeroFailures).toBe(false);
  });

  it("resume polls a RUNNING run and never starts a check", async () => {
    const s = setup();
    s.shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED", J2), run("RUNNING", J)], nextCursor: null }));
    await s.c.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.shared.listCheckRuns).toHaveBeenCalledWith({ path: { projectId: P }, query: { limit: 20 } });
    expect(s.shared.getJob).toHaveBeenCalledWith({ path: { projectId: P, jobId: J } });
    expect(s.shared.startCheck).not.toHaveBeenCalled();
    expect(s.c.getState().runId).toBe(J);
    await s.c.start(snapshot, "rv");
    expect(s.shared.startCheck).not.toHaveBeenCalled();
  });

  it("resume shows the newest run read-only when none is in flight", async () => {
    const s = setup();
    s.shared.listCheckRuns.mockResolvedValue(ok({ items: [run("FAILED", J2), run("SUCCEEDED", J)], nextCursor: null }));
    await s.c.resume();
    expect(s.c.getState().runId).toBe(J2);
    expect(s.shared.getJob).not.toHaveBeenCalled();
    expect(s.shared.startCheck).not.toHaveBeenCalled();
  });

  it("resume prefers the current snapshot's runs, falling back to the project's", async () => {
    const s = setup();
    s.shared.listCheckRuns.mockResolvedValueOnce(ok({ items: [], nextCursor: null }));
    s.shared.listCheckRuns.mockResolvedValueOnce(ok({ items: [run("SUCCEEDED")], nextCursor: null }));
    await s.c.resume(S);
    expect(s.shared.listCheckRuns.mock.calls.map((c) => c[0])).toEqual([
      { path: { projectId: P }, query: { limit: 20, snapshotId: S } },
      { path: { projectId: P }, query: { limit: 20 } },
    ]);
    expect(s.c.getState().runId).toBe(J);
  });

  it("drops replies after reset()", async () => {
    const s = setup();
    let release!: (v: never) => void;
    s.shared.listCheckRuns.mockImplementation(() => new Promise((r) => { release = r as never; }));
    const p = s.c.resume();
    s.c.reset();
    release(ok({ items: [run("SUCCEEDED")], nextCursor: null }));
    await p;
    expect(s.c.getState().runId).toBeNull();
    expect(s.shared.listFindings).not.toHaveBeenCalled();
  });

  it("drops a late findings reply after select(other)", async () => {
    const s = setup();
    s.shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED", J), run("SUCCEEDED", J2)], nextCursor: null }));
    let release!: (v: never) => void;
    s.shared.listFindings.mockImplementationOnce(() => new Promise((r) => { release = r as never; }));
    void s.c.resume();
    await flush();
    s.shared.listFindings.mockResolvedValueOnce(ok({ items: [finding("new")], nextCursor: null }));
    await s.c.select(J2);
    release(ok({ items: [finding("old")], nextCursor: null }));
    await flush();
    expect(s.c.getState().runId).toBe(J2);
    expect(s.c.getState().findings.map((f) => f.id)).toEqual(["new"]);
  });

  it("pages findings with the cursor and resets on filter change", async () => {
    const s = setup();
    s.shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED")], nextCursor: null }));
    s.shared.listFindings.mockResolvedValueOnce(ok({ items: [finding("a")], nextCursor: "c1" }));
    await s.c.resume();
    s.shared.listFindings.mockResolvedValueOnce(ok({ items: [finding("b")], nextCursor: null }));
    await s.c.loadMore();
    expect(s.c.getState().findings.map((f) => f.id)).toEqual(["a", "b"]);
    expect((s.shared.listFindings.mock.calls[1]![0] as { query: { cursor: string } }).query.cursor).toBe("c1");
    await s.c.loadMore();
    expect(s.shared.listFindings).toHaveBeenCalledTimes(2);
    s.shared.listFindings.mockResolvedValueOnce(ok({ items: [finding("x", "FAIL")], nextCursor: null }));
    s.c.setStatusFilter("FAIL");
    await flush();
    expect((s.shared.listFindings.mock.calls[2]![0] as { query: Record<string, unknown> }).query).toMatchObject({ status: "FAIL" });
    expect((s.shared.listFindings.mock.calls[2]![0] as { query: Record<string, unknown> }).query).not.toHaveProperty("cursor");
    expect(s.c.getState().findings.map((f) => f.id)).toEqual(["x"]);
  });

  it("loadMore is a no-op while a page is in flight", async () => {
    const s = setup();
    s.shared.listCheckRuns.mockResolvedValue(ok({ items: [run("SUCCEEDED")], nextCursor: null }));
    s.shared.listFindings.mockResolvedValueOnce(ok({ items: [finding("a")], nextCursor: "c1" }));
    await s.c.resume();
    s.shared.listFindings.mockImplementationOnce(() => new Promise(() => {}));
    void s.c.loadMore();
    await s.c.loadMore();
    expect(s.shared.listFindings).toHaveBeenCalledTimes(2);
  });

  it("cancels with If-Match from the last getJob and maps 403", async () => {
    const s = setup();
    await s.c.start(snapshot, "rv");
    await s.c.cancel();
    expect(s.shared.cancelJob).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.c.getState().canCancel).toBe(true);
    s.shared.cancelJob.mockResolvedValueOnce(err(403, "FORBIDDEN"));
    await s.c.cancel("vì sao đó");
    const [req] = s.shared.cancelJob.mock.calls[0]!;
    expect(req).toEqual({ path: { projectId: P, jobId: J }, header: { "If-Match": "etag-1" }, body: { reason: "vì sao đó" } });
    expect(s.c.getState().error).toBe("Bạn không có quyền hủy");
    await s.c.cancel("vì sao đó");
    expect(s.c.getState().jobState).toBe("CANCEL_REQUESTED");
    expect(s.c.getState().canCancel).toBe(false);
  });

  it("maps start errors to Vietnamese, unknown codes to a generic message", async () => {
    const s = setup();
    s.shared.startCheck.mockResolvedValueOnce(err(409, "CHECK_SNAPSHOT_STALE"));
    await s.c.start(snapshot, "rv");
    expect(s.c.getState().error).toMatch(/Snapshot/);
    s.shared.startCheck.mockResolvedValueOnce(err(500, "WEIRD"));
    await s.c.start(snapshot, "rv");
    expect(s.c.getState().error).not.toContain("WEIRD");
    expect(s.c.getState().error).not.toBeNull();
  });

  it("ignores start while resume is still listing runs", async () => {
    const s = setup();
    let release!: (v: never) => void;
    s.shared.listCheckRuns.mockImplementationOnce(() => new Promise((r) => { release = r as never; }));
    const p = s.c.resume();
    expect(s.c.getState().loadingRuns).toBe(true);
    await s.c.start(snapshot, "rv");
    release(ok({ items: [run("RUNNING")], nextCursor: null }));
    await p;
    expect(s.shared.startCheck).not.toHaveBeenCalled();
    expect(s.c.getState().loadingRuns).toBe(false);
    expect(s.c.getState().runId).toBe(J);
  });

  it("ignores select while a start is in flight", async () => {
    const s = setup();
    let release!: (v: never) => void;
    s.shared.startCheck.mockImplementationOnce(() => new Promise((r) => { release = r as never; }));
    const p = s.c.start(snapshot, "rv");
    await s.c.select(J2);
    release(ok(job("QUEUED")));
    await p;
    expect(s.shared.getCheckRun).not.toHaveBeenCalled();
    expect(s.c.getState().runId).toBe(J);
  });

  it("stops offering cancel when polling ends on a fatal getJob error", async () => {
    const s = setup();
    await s.c.start(snapshot, "rv");
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.c.getState().canCancel).toBe(true);
    s.shared.getJob.mockResolvedValueOnce(err(404, "NOT_FOUND"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.c.getState().error).toBe("Không tìm thấy lần kiểm tra này.");
    expect(s.c.getState().canCancel).toBe(false);
  });
});

describe("check-run browser safety", () => {
  it.each(["./check-run-controller.ts", "./check-run-messages.ts"])("%s has no node: import or idempotency header", (file) => {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    expect(src).not.toMatch(/(?:from\s*|require\(\s*|import\(\s*|import\s*)["']node:/);
    expect(src).not.toContain("Idempotency-Key");
  });
});

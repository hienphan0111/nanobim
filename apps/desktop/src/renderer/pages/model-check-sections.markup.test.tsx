// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureController, type CaptureApi } from "./capture-controller";
import { FocusController, localFocusSend, type FocusApi } from "./focus-controller";
import { IssueFromCaptureController } from "./issue-from-capture-controller";
import { CaptureSection } from "./capture-section";
import { CheckRunSection, type CheckRunSectionProps } from "./check-run-section.js";
import type { CheckRun, CheckSnapshot } from "./check-run-controller.js";
import { ModelRulesSection } from "./model-rules-section.js";
import type { SnapshotElement, SnapshotView } from "./snapshot-controller.js";
import type { RevitContext } from "./revit-connection-controller";

const frame = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const ok = (result: unknown): never => ({ ...frame, method: "m", ok: true, statusCode: 200, result }) as never;
const fail = (statusCode: number, code: string): never =>
  ({ ...frame, method: "x", ok: false, statusCode, error: { code, message: "x", correlationId: "c", retryable: false } }) as never;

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
const q = (sel: string) => container.querySelectorAll(sel);
const click = (el: Element | undefined) => act(async () => (el as HTMLElement).click());
const buttonByText = (t: string) => [...q("button")].find((b) => b.textContent === t);

describe("ModelRulesSection markup", () => {
  const MARK = "builtin:ALL_MODEL_MARK";
  const el = (i: number, mark: string | null): SnapshotElement => ({
    uniqueId: `uid-${i}`, documentKey: "DOC", linkInstancePath: [], parameters: [{ parameterIdentity: MARK, value: mark }],
  });
  const elements = [el(1, null), el(2, "A"), el(3, "B")];
  const view: SnapshotView = {
    kind: "DONE", state: "COMPLETE", epochStart: 1, epochEnd: 2,
    coverage: { expected: 3, read: 3, failed: 0, unsupported: 0 }, elements,
  };

  it("renders metric cards, a data table and red severity badges after a run", async () => {
    await act(async () => root.render(<ModelRulesSection view={view} fields={[MARK]} running={false} now={() => 0} />));
    expect(q("section.panel h2")).toHaveLength(1);
    expect(buttonByText("Kiểm tra")!.className).toBe("button primary");
    expect(q(".metric-card")).toHaveLength(0);
    await click(buttonByText("Kiểm tra"));
    expect(q(".metric-card").length).toBe(4);
    expect(q("table.data-table").length).toBe(2);
    expect(q("table.data-table .badge.red").length).toBeGreaterThan(0);
    expect(q(".table-bottom button.button.small").length).toBe(2);
    expect(q(".note.blue").length).toBeGreaterThan(0);
  });
});

describe("CheckRunSection markup", () => {
  const J = "22222222-2222-4222-8222-222222222222";
  const S = "44444444-4444-4444-8444-444444444444";
  const run = (state: string, over: Partial<CheckRun> = {}): CheckRun => ({
    id: J, snapshotId: S, rulesetVersionId: "rv", scopeHash: "h", state: state as CheckRun["state"],
    createdAt: "2026-11-28T00:00:00Z", createdBy: "u", completedAt: null,
    coverage: { elements: { expected: 7, read: 7, unsupported: 0, failed: 0 }, rules: { rules: 1, evaluatedRows: 1, notEvaluatedRows: 0 } },
    ruleSummaries: [{ ruleVersionId: "v", ruleId: "r", title: "Rule one", severity: "LOW", pass: 1, fail: 1, notApplicable: 0, notEvaluated: 0 }],
    findingCount: 1, ...over,
  });
  const snapshot = { id: S, scope: { kind: "ALL_MODEL", elementRefs: [], includeLinks: false, scopeHash: "h" } } as unknown as CheckSnapshot;
  const ruleset = { id: "rv", rulesetId: "rs", version: 3, title: "Baseline", source: "SYSTEM_BASELINE", rules: [] };
  async function mount(state: string, findings: unknown[]) {
    const shared = {
      startCheck: vi.fn(), getJob: vi.fn(), cancelJob: vi.fn(),
      getCheckRun: vi.fn(async () => ok(run(state))),
      listCheckRuns: vi.fn(async () => ok({ items: [run(state)], nextCursor: null })),
      listFindings: vi.fn(async () => ok({ items: findings, nextCursor: null })),
      listRulesetVersions: vi.fn(async () => ok({ items: [ruleset], nextCursor: null })),
    };
    const props = {
      api: { shared } as unknown as CheckRunSectionProps["api"],
      projectId: "11111111-1111-4111-8111-111111111111", timezone: "UTC", snapshot,
      startEnabled: true, resumeEnabled: true, rulesetEnabled: true, modelKey: "m", userId: null,
    };
    await act(async () => root.render(<CheckRunSection {...props} />));
    await act(async () => undefined);
  }

  it("PARTIAL run: amber badge and note, findings in a data table", async () => {
    await mount("PARTIAL", [{
      id: "f1", runId: J, ruleVersionId: "v", ruleId: "R1", status: "FAIL", severity: "LOW", elementUniqueId: "uid-1",
      actual: "bad", expected: "REQUIRED", evidenceRevisionIds: [], issueId: null,
    }]);
    expect(q("section.panel h2")).toHaveLength(1);
    expect(q(".badge.amber").length).toBeGreaterThan(0);
    expect(q(".note.amber[role=alert]")).toHaveLength(1);
    expect(q("table.data-table").length).toBe(2);
    expect(buttonByText("Kiểm tra trên server")!.className).toBe("button primary");
  });

  it("no findings renders an empty state", async () => {
    await mount("SUCCEEDED", []);
    expect(q(".badge.green").length).toBeGreaterThan(0);
    expect(q(".empty-state")).toHaveLength(1);
  });
});

describe("CaptureSection markup", () => {
  const ctx: RevitContext = { bindingId: "00000000-0000-4000-8000-000000000001", sessionId: "00000000-0000-4000-8000-000000000002", documentKey: "k1", epoch: 3, revitBuild: "25.0" };
  const SHA = "0123456789abcdef0123456789abcdef";
  const vp = {
    id: "vp1", imageRevisionId: "r1", imageSha256: SHA, capturedAt: "2026-11-06T00:00:00Z", sourceKind: "REVIT_CAPTURE",
    target: { context: ctx, viewUniqueId: "v1", elementUniqueIds: ["a"] },
  };
  const img = { viewpointId: "vp1", mediaType: "image/png", sha256: SHA, byteLength: 3, imageUrl: "app://mach-bim/__viewpoint-image/u1", expiresAt: "x" };
  async function mount(captured: never) {
    const captureViewpoint = vi.fn<CaptureApi["captureViewpoint"]>(async () => captured);
    const getViewpointImage = vi.fn<CaptureApi["getViewpointImage"]>(async () => ok(img));
    const controller = new CaptureController({ api: { captureViewpoint, getViewpointImage }, newIntentId: () => "i", hashScope: () => "h" });
    const focusViewpoint = vi.fn<FocusApi["focusViewpoint"]>();
    const focusController = new FocusController({ send: localFocusSend({ focusViewpoint }), newIntentId: () => "f" });
    const issueController = new IssueFromCaptureController({ assets: { uploadViewpointImage: vi.fn() }, shared: { finalizeUpload: vi.fn(), createViewpoint: vi.fn(), createIssue: vi.fn() } });
    await act(async () =>
      root.render(
        <CaptureSection
          controller={controller} focusController={focusController} projectId="11111111-1111-4111-8111-111111111111"
          timezone="UTC" context={ctx} activeView={{ uniqueId: "v1", name: "Level 1" }} issueController={issueController}
          issueApi={{ shared: { createIssue: vi.fn() } }} userId={null}
        />,
      ),
    );
    await click(buttonByText("Chụp view"));
  }

  it("renders the panel, facts and the issue form inside label.field", async () => {
    await mount(ok(vp));
    expect(q("section.panel h2")).toHaveLength(1);
    expect(buttonByText("Chụp view")!.className).toBe("button primary");
    expect(q("dl.model-check-facts")).toHaveLength(1);
    await click(buttonByText("Tạo issue từ ảnh này"));
    const inputs = [...q("form input:not([type=checkbox]), form textarea, form select")];
    expect(inputs.length).toBeGreaterThan(0);
    for (const i of inputs) expect(i.closest("label.field")).not.toBeNull();
  });

  it("capture failure renders a red alert note", async () => {
    await mount(fail(422, "CAPTURE_FAILED"));
    expect(q(".note.red[role=alert]")).toHaveLength(1);
  });
});

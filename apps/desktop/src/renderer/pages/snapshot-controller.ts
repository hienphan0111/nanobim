import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { snapshotScopeHash, type SnapshotScopeHashInput } from "./snapshot-scope-hash";
import type { SnapshotErrorKind } from "./snapshot-messages";
import type { RevitContext } from "./revit-connection-controller";
import type { SnapshotPublishInput } from "./snapshot-publish-controller";

export type SnapshotApi = Pick<BridgeApi["local"], "startSnapshot" | "getSnapshotPage">;
type PageResult = BridgeResult<"local.startSnapshot">;
export type SnapshotElement = PageResult["elements"][number];
export type SnapshotCoverage = PageResult["coverage"];
export type SnapshotScopeKind = "SELECTED_ELEMENTS" | "ACTIVE_VIEW" | "EXPLICIT_IDS";
export type SnapshotDoneState = "COMPLETE" | "PARTIAL" | "STALE" | "FAILED";

export interface SnapshotClock<H = unknown> {
  setTimeout(fn: () => void, ms: number): H;
  clearTimeout(handle: H): void;
}

export interface SnapshotVisibility {
  isVisible(): boolean;
  subscribe(cb: () => void): () => void;
}

export interface SnapshotDeps {
  api: SnapshotApi;
  clock: SnapshotClock;
  visibility: SnapshotVisibility;
  newIntentId(): string;
  hashScope?(input: SnapshotScopeHashInput): string | Promise<string>;
}

export interface SnapshotTarget {
  projectId: string;
  context: RevitContext;
}

export interface SnapshotRunInput {
  kind: SnapshotScopeKind;
  elementRefs: readonly string[];
  fields: readonly string[];
}

export type SnapshotView =
  | { kind: "IDLE" }
  | { kind: "STARTING" }
  | { kind: "READING"; read: number; expected: number }
  | {
      kind: "DONE";
      state: SnapshotDoneState;
      coverage: SnapshotCoverage;
      epochStart: number;
      epochEnd: number;
      elements: SnapshotElement[];
    }
  | { kind: "ERROR"; errorKind: SnapshotErrorKind };

/** What the last startSnapshot sent, plus the agent snapshot id: the publish payload minus the project. */
export type SnapshotRequest = Omit<SnapshotPublishInput, "projectId">;

export const SNAPSHOT_POLL_INTERVAL_MS = 500;
export const SNAPSHOT_MAX_ELEMENTS = 10_000;

const DIRECT_KINDS: ReadonlySet<string> = new Set<SnapshotErrorKind>([
  "CONTEXT_MISMATCH",
  "SNAPSHOT_STALE",
  "REVIT_BUSY",
  "SCOPE_UNSUPPORTED",
  "LOCAL_HANDSHAKE_REQUIRED",
  "DEVICE_NOT_ENROLLED",
  "NOT_FOUND",
  "CURSOR_INVALID",
  "AGENT_UNAVAILABLE",
]);

function mapError(statusCode: number, code: string): SnapshotErrorKind {
  if (code === "CAPABILITY_NOT_ENABLED") return "SIGNED_OUT";
  if (DIRECT_KINDS.has(code)) return code as SnapshotErrorKind;
  if (statusCode === 400) return "INVALID";
  return "UNKNOWN";
}

type Outcome =
  | { type: "ok"; page: PageResult }
  | { type: "transport"; statusCode: number; code: string }
  | { type: "verdict"; statusCode: number; code: string };

async function classify(
  call: () => Promise<{ result: PageResult } | { statusCode: number; error: { code: string } }>,
): Promise<Outcome> {
  try {
    const frame = await call();
    if ("error" in frame) {
      const { statusCode } = frame;
      const code = frame.error.code;
      return statusCode >= 500 ? { type: "transport", statusCode, code } : { type: "verdict", statusCode, code };
    }
    return { type: "ok", page: frame.result };
  } catch {
    return { type: "transport", statusCode: 0, code: "" };
  }
}

/** Starts a snapshot on the local agent and tails its pages into a single view model. */
export class SnapshotController {
  private target: SnapshotTarget | null = null;
  private view: SnapshotView = { kind: "IDLE" };
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeVisibility: () => void;
  private generation = 0;
  private disposed = false;
  private timer: unknown = null;
  /** A poll is due but waits for the window to become visible. */
  private pollPending = false;
  private snapshotId = "";
  private request: SnapshotRequest | null = null;
  private scopeHash = "";
  private cursor: string | null = null;
  private retried = false;
  private elements: SnapshotElement[] = [];

  constructor(private readonly deps: SnapshotDeps) {
    this.unsubscribeVisibility = deps.visibility.subscribe(() => this.onVisibility());
  }

  getState = (): SnapshotView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Request of the current snapshot, as sent to the agent; null until the first page is accepted. */
  getRequest = (): SnapshotRequest | null => this.request;

  isRunning(): boolean {
    return this.view.kind === "STARTING" || this.view.kind === "READING";
  }

  setTarget(target: SnapshotTarget | null): void {
    if (this.disposed) return;
    const prev = this.target;
    this.target = target;
    if (prev === null && target === null) return;
    if (prev !== null && target !== null && prev.projectId === target.projectId && sameContext(prev.context, target.context)) return;
    this.reset();
    this.setView({ kind: "IDLE" });
  }

  run(input: SnapshotRunInput): void {
    if (this.disposed || this.target === null || this.isRunning()) return;
    this.reset();
    void this.start(input, this.target);
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
    this.unsubscribeVisibility();
    this.listeners.clear();
  }

  private reset(): void {
    this.generation++;
    this.request = null;
    this.clearTimer();
    this.pollPending = false;
    this.elements = [];
    this.cursor = null;
    this.retried = false;
  }

  private clearTimer(): void {
    if (this.timer !== null) this.deps.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private async start(input: SnapshotRunInput, target: SnapshotTarget): Promise<void> {
    const generation = this.generation;
    this.setView({ kind: "STARTING" });
    const elementRefs = input.kind === "EXPLICIT_IDS" ? [...input.elementRefs] : [];
    const [firstField, ...remainingFields] = input.fields;
    if (firstField === undefined) {
      this.fail("INVALID");
      return;
    }
    const fields: [string, ...string[]] = [firstField, ...remainingFields];
    let scopeHash: string;
    try {
      scopeHash = await (this.deps.hashScope ?? snapshotScopeHash)({
        kind: input.kind,
        elementRefs,
        includeLinks: false,
        fields,
      });
    } catch {
      if (generation === this.generation) this.fail("UNKNOWN");
      return;
    }
    if (generation !== this.generation) return;
    const intentId = this.deps.newIntentId();
    const { projectId } = target;
    const body = {
      expectedContext: target.context,
      scope: { kind: input.kind, elementRefs, includeLinks: false, scopeHash },
      fields,
    };
    const send = () =>
      classify(() =>
        this.deps.api.startSnapshot(
          { path: { projectId }, header: {}, body },
          { intentId },
        ),
      );
    let outcome = await send();
    if (generation !== this.generation) return;
    if (outcome.type === "transport") {
      outcome = await send();
      if (generation !== this.generation) return;
    }
    if (outcome.type === "ok") {
      this.scopeHash = scopeHash;
      this.snapshotId = outcome.page.snapshotId;
      this.request = { snapshotId: outcome.page.snapshotId, ...body };
      this.applyPage(outcome.page);
      return;
    }
    if (outcome.type === "transport") {
      this.fail(outcome.statusCode === 503 ? "AGENT_UNAVAILABLE" : "UNKNOWN");
      return;
    }
    this.fail(mapError(outcome.statusCode, outcome.code));
  }

  private fail(errorKind: SnapshotErrorKind): void {
    this.clearTimer();
    this.pollPending = false;
    this.elements = [];
    this.setView({ kind: "ERROR", errorKind });
  }

  private applyPage(page: PageResult): void {
    if (page.snapshotId !== this.snapshotId || page.scopeHash !== this.scopeHash) {
      this.fail("INVALID");
      return;
    }
    if (page.state === "STALE" || page.state === "FAILED") {
      // Data is never merged across epochs; the client echoes the agent's state.
      this.elements = [];
      this.setView({
        kind: "DONE",
        state: page.state,
        coverage: page.coverage,
        epochStart: page.epochStart,
        epochEnd: page.epochEnd,
        elements: [],
      });
      return;
    }
    if (this.elements.length + page.elements.length > SNAPSHOT_MAX_ELEMENTS) {
      this.fail("INVALID");
      return;
    }
    this.elements.push(...page.elements);
    if (page.state === "READING") {
      if (page.nextCursor === null) {
        this.fail("INVALID");
        return;
      }
      this.cursor = page.nextCursor;
      this.retried = false;
      this.setView({ kind: "READING", read: page.coverage.read, expected: page.coverage.expected });
      this.scheduleNext();
      return;
    }
    if (page.nextCursor === null) {
      this.setView({
        kind: "DONE",
        state: page.state,
        coverage: page.coverage,
        epochStart: page.epochStart,
        epochEnd: page.epochEnd,
        elements: this.elements,
      });
      return;
    }
    // The snapshot is finished but its pages are not all read: fetch the rest without delay.
    this.cursor = page.nextCursor;
    this.retried = false;
    this.setView({ kind: "READING", read: page.coverage.read, expected: page.coverage.expected });
    if (!this.deps.visibility.isVisible()) {
      this.pollPending = true;
      return;
    }
    void this.poll();
  }

  private scheduleNext(): void {
    if (this.disposed || this.timer !== null) return;
    if (!this.deps.visibility.isVisible()) {
      this.pollPending = true;
      return;
    }
    this.pollPending = false;
    const generation = this.generation;
    this.timer = this.deps.clock.setTimeout(() => {
      this.timer = null;
      if (generation !== this.generation) return;
      if (!this.deps.visibility.isVisible()) {
        this.pollPending = true;
        return;
      }
      void this.poll();
    }, SNAPSHOT_POLL_INTERVAL_MS);
  }

  private onVisibility(): void {
    if (this.disposed) return;
    if (!this.deps.visibility.isVisible()) {
      if (this.timer !== null) {
        this.clearTimer();
        this.pollPending = true;
      }
      return;
    }
    if (this.pollPending && this.view.kind === "READING") this.scheduleNext();
  }

  private async poll(): Promise<void> {
    const target = this.target;
    const cursor = this.cursor;
    if (target === null || cursor === null) return;
    const generation = this.generation;
    const { projectId } = target;
    const snapshotId = this.snapshotId;
    const outcome = await classify(() =>
      this.deps.api.getSnapshotPage({ path: { projectId, snapshotId }, query: { cursor } }),
    );
    if (generation !== this.generation) return;
    if (outcome.type === "ok") {
      this.applyPage(outcome.page);
    } else if (outcome.type === "transport") {
      if (this.retried) {
        this.fail("AGENT_UNAVAILABLE");
        return;
      }
      this.retried = true;
      this.scheduleNext();
    } else {
      this.fail(mapError(outcome.statusCode, outcome.code));
    }
  }

  private setView(view: SnapshotView): void {
    this.view = view;
    if (this.disposed) return;
    for (const l of this.listeners) l();
  }
}

function sameContext(a: RevitContext, b: RevitContext): boolean {
  return (
    a.bindingId === b.bindingId &&
    a.sessionId === b.sessionId &&
    a.documentKey === b.documentKey &&
    a.epoch === b.epoch &&
    a.revitBuild === b.revitBuild
  );
}

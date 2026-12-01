import type { BridgeApi, BridgeResponse } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { validateIssueCreate } from "@mach-bim/issue-core";
import type { CheckFinding, CheckRun } from "./check-run-controller";
import { buildIssueCreateBody, type IssueCreateValues } from "./issue-create-controller";
import { issueFromFindingMessages as msg } from "./issue-from-finding-messages";

export type IssueFromFindingApi = { shared: Pick<BridgeApi["shared"], "createIssue"> };

export type IssueFromFindingState =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "duplicate"; existingIssueId: string }
  | { kind: "failed"; errorKind: string }
  | { kind: "done"; issue: BridgeResult<"shared.createIssue"> };

export const TITLE_MAX = 200;
export const REASON_MAX = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cutTitle(title: string): string {
  if (title.length <= TITLE_MAX) return title;
  const last = title.charCodeAt(TITLE_MAX - 1);
  // Do not leave a lone high surrogate at the cut.
  return title.slice(0, last >= 0xd800 && last <= 0xdbff ? TITLE_MAX - 1 : TITLE_MAX);
}

/** Prefilled create-issue values for a FAIL finding. */
export function findingIssuePrefill(finding: CheckFinding, run: CheckRun, ruleTitle?: string): IssueCreateValues {
  const summary = run.ruleSummaries?.find((r) => r.ruleVersionId === finding.ruleVersionId);
  const name = ruleTitle ?? summary?.title ?? finding.ruleId ?? finding.ruleVersionId;
  const actual = finding.actual === null ? msg.noValue : String(finding.actual);
  return {
    title: cutTitle(`${name} – ${finding.elementUniqueId ?? ""}`),
    description: `Thực tế: ${actual}\nMong đợi: ${String(finding.expected ?? msg.noValue)}\nLần kiểm tra: ${run.id}`,
    severity: finding.severity,
    assigneeId: "",
    dueDate: "",
  };
}

/** Creates an issue from a finding; a 409 FINDING_ALREADY_LINKED can be resent with a reason. */
export class IssueFromFindingController {
  private state: IssueFromFindingState = { kind: "idle" };
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private disposed = false;
  private last: IssueCreateValues | null = null;
  /** Kept while the outcome of a sent body is unknown, so resending that same body replays it. */
  private intent: { id: string; key: string } | null = null;
  private fieldErrors: Readonly<Record<string, string>> = {};

  constructor(
    private readonly api: IssueFromFindingApi,
    private readonly projectId: string,
    private readonly finding: CheckFinding,
    private readonly run: CheckRun,
    private readonly bindingId: string,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
  ) {}

  getState = (): IssueFromFindingState => this.state;
  getFieldErrors = (): Readonly<Record<string, string>> => this.fieldErrors;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async submit(values: IssueCreateValues): Promise<void> {
    if (this.disposed || this.state.kind === "submitting" || this.state.kind === "done") return;
    const body = this.body(values);
    const checked = validateIssueCreate(body);
    if (!checked.ok) {
      const errors: Record<string, string> = {};
      for (const e of checked.errors) errors[e.path] ??= e.code;
      this.fieldErrors = errors;
      this.notify();
      return;
    }
    this.fieldErrors = {};
    this.last = values;
    await this.send(body);
  }

  async resendWithReason(reason: string): Promise<void> {
    if (this.disposed || this.state.kind !== "duplicate" || this.last === null) return;
    const trimmed = reason.trim();
    if (trimmed.length < 1 || trimmed.length > REASON_MAX) {
      this.fieldErrors = { "/duplicateReason": msg.reasonInvalid };
      this.notify();
      return;
    }
    this.fieldErrors = {};
    await this.send(this.body(this.last, trimmed));
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.listeners.clear();
  }

  private body(values: IssueCreateValues, duplicateReason?: string) {
    return buildIssueCreateBody(
      values,
      { kind: "MODEL" as const, bindingId: this.bindingId, snapshotId: this.run.snapshotId },
      { findingId: this.finding.id, ...(duplicateReason === undefined ? {} : { duplicateReason }) },
    );
  }

  private async send(body: ReturnType<IssueFromFindingController["body"]>): Promise<void> {
    const generation = ++this.generation;
    // Same body => same intentId (API-5): a retry after a lost reply or a 5xx is deduped by the
    // server. The reason resend has another body, so it gets a new intent and is not a replay.
    const key = JSON.stringify(body);
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    this.setState({ kind: "submitting" });
    let next: IssueFromFindingState;
    // Only a lost reply or a 5xx may be retried under the same intent; any 4xx verdict ends it.
    let intentEnded = false;
    try {
      const frame = await this.api.shared.createIssue({ path: { projectId: this.projectId }, body }, { intentId });
      intentEnded = !("error" in frame) || frame.statusCode < 500;
      next = this.fromFrame(frame);
    } catch {
      next = { kind: "failed", errorKind: "REQUEST_FAILED" };
    }
    if (generation !== this.generation) return;
    if (intentEnded) this.intent = null;
    this.setState(next);
  }

  private fromFrame(frame: BridgeResponse<"shared.createIssue">): IssueFromFindingState {
    if (!("error" in frame)) return { kind: "done", issue: frame.result };
    const { statusCode, error } = frame;
    if (statusCode === 409 && error.code === "FINDING_ALREADY_LINKED") {
      const id = error.details?.["issueId"];
      return typeof id === "string" && UUID.test(id)
        ? { kind: "duplicate", existingIssueId: id }
        : { kind: "failed", errorKind: "REQUEST_FAILED" };
    }
    if (statusCode === 403) return { kind: "failed", errorKind: "FORBIDDEN" };
    if (statusCode === 422 && (error.fieldErrors ?? []).some((e) => e.path === "/body/findingId")) {
      return { kind: "failed", errorKind: "FINDING_NOT_LINKABLE" };
    }
    return { kind: "failed", errorKind: error.code || "REQUEST_FAILED" };
  }

  private setState(state: IssueFromFindingState): void {
    this.state = state;
    this.notify();
  }

  private notify(): void {
    for (const l of this.listeners) l();
  }
}

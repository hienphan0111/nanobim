import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { JobState } from "@mach-bim/job-core";
import { Badge, EmptyState, Notice, Panel, type Tone } from "../ui/components.js";
import { Icon } from "../ui/icons.js";
import "./model-check-sections.css";
import { formatInZone } from "../format-time.js";
import {
  CheckRunController,
  type CheckFinding,
  type CheckRun,
  type CheckRunApi,
  type CheckSnapshot,
  type StatusFilter,
} from "./check-run-controller.js";
import { statusLabel, statusTone } from "./issue-list.js";
import { pendingIssueOpen } from "./pending-issue-open.js";
import { IssueCreateForm } from "./issue-create.js";
import { EMPTY_DIRECTORY, type MemberDirectory } from "./member-directory.js";
import {
  IssueFromFindingController,
  findingIssuePrefill,
  REASON_MAX,
  type IssueFromFindingApi,
} from "./issue-from-finding-controller.js";
import { issueFromFindingErrorMessage, issueFromFindingMessages as fm } from "./issue-from-finding-messages.js";
import { checkRunMessages, checkRunSectionMessages as m, findingReasonText } from "./check-run-messages.js";

type RulesetVersion = BridgeResult<"shared.listRulesetVersions">["items"][number];

export interface CheckRunSectionProps {
  api: { shared: CheckRunApi["shared"] & IssueFromFindingApi["shared"] & Pick<BridgeApi["shared"], "listRulesetVersions"> };
  projectId: string;
  timezone: string;
  /** Published server snapshot; null until publish succeeded. */
  snapshot: CheckSnapshot | null;
  startEnabled: boolean;
  resumeEnabled: boolean;
  rulesetEnabled: boolean;
  /** Changes with the picked model: drops the shown run. */
  modelKey: string | null;
  /** Signed-in user; the default assignee of an issue made from a finding. */
  userId: string | null;
  /** Project members: assignee names in the issue form, and whether this user may create an issue. */
  directory?: MemberDirectory;
}

// Run state -> badge tone: done green, in progress blue, partial/cancelling amber, failed/cancelled red.
const STATE_TONE: Record<JobState, Tone> = {
  SUCCEEDED: "green",
  RUNNING: "blue",
  QUEUED: "blue",
  PARTIAL: "amber",
  CANCEL_REQUESTED: "amber",
  FAILED: "red",
  CANCELLED: "red",
};
const stateTone = (state: string): Tone => (Object.hasOwn(STATE_TONE, state) ? STATE_TONE[state as JobState] : "gray");

function actualText(f: CheckFinding): string {
  return f.actual === null ? m.absent : String(f.actual);
}

const short = (id: string): string => (id.length > 12 ? `${id.slice(0, 12)}…` : id);

const FIXED_SOURCE = { kind: "MODEL" } as const;

function openIssue(issueId: string): void {
  pendingIssueOpen.request(issueId);
  window.location.hash = "#/issues";
}

interface FindingIssuePanelProps {
  directory: MemberDirectory;
  api: IssueFromFindingApi;
  projectId: string;
  userId: string | null;
  finding: CheckFinding;
  run: CheckRun;
  bindingId: string;
  onCreated: () => void;
  onClose: () => void;
}

function FindingIssuePanel(props: FindingIssuePanelProps) {
  const [controller, setController] = useState<IssueFromFindingController | null>(null);
  const first = useRef(props);
  useEffect(() => {
    // Created in the effect so StrictMode's setup replay gets a fresh, undisposed controller.
    const { api, projectId, finding, run, bindingId } = first.current;
    const next = new IssueFromFindingController(api, projectId, finding, run, bindingId);
    setController(next);
    return () => next.dispose();
  }, []);
  return controller === null ? null : <FindingIssueBody {...props} controller={controller} />;
}

function FindingIssueBody({ api, projectId, userId, finding, run, directory, onCreated, onClose, controller }: FindingIssuePanelProps & {
  controller: IssueFromFindingController;
}) {
  const [initial] = useState(() => ({ ...findingIssuePrefill(finding, run), assigneeId: userId ?? "" }));
  const [reason, setReason] = useState("");
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const fieldErrors = useSyncExternalStore(controller.subscribe, controller.getFieldErrors, controller.getFieldErrors);
  const onCreatedRef = useRef(onCreated);
  onCreatedRef.current = onCreated;
  const doneId = state.kind === "done" ? state.issue.id : null;
  useEffect(() => {
    if (doneId !== null) onCreatedRef.current();
  }, [doneId]);
  const busy = state.kind === "submitting" || state.kind === "duplicate";
  const trimmed = reason.trim();
  return (
    <div className="model-check-finding-issue">
      {state.kind !== "done" && (
        <IssueCreateForm
          api={api}
          projectId={projectId}
          userId={userId}
          onCreated={() => undefined}
          onCancel={onClose}
          fixedSource={FIXED_SOURCE}
          directory={directory}
          busy={busy}
          initialValues={initial}
          onSubmit={(values) => controller.submit(values)}
        />
      )}
      {state.kind === "failed" && <Notice tone="red">{issueFromFindingErrorMessage(state.errorKind)}</Notice>}
      {state.kind === "duplicate" && (
        <>
          <Notice tone="amber">
            {fm.duplicateNotice}{" "}
            <a
              className="link-button"
              href="#/issues"
              onClick={(e) => {
                e.preventDefault();
                openIssue(state.existingIssueId);
              }}
            >
              {fm.openExisting}
            </a>
          </Notice>
          <div className="field">
            <label htmlFor="finding-issue-reason">{fm.fieldReason}</label>
            <textarea
              id="finding-issue-reason"
              value={reason}
              maxLength={REASON_MAX}
              onChange={(e) => setReason(e.target.value)}
            />
            <span className="counter">{fm.reasonCounter(reason.length, REASON_MAX)}</span>
          </div>
          {fieldErrors["/duplicateReason"] !== undefined && <Notice tone="red">{fm.reasonInvalid}</Notice>}
          <button
            type="button"
            className="button primary"
            disabled={trimmed.length < 1}
            onClick={() => void controller.resendWithReason(reason)}
          >
            {fm.resendSecond}
          </button>
        </>
      )}
      {state.kind === "done" && (
        <Notice tone="green">
          {fm.created(state.issue.title)}{" "}
          <a
            className="link-button"
            href="#/issues"
            onClick={(e) => {
              e.preventDefault();
              openIssue(state.issue.id);
            }}
          >
            {fm.openCreated}
          </a>
        </Notice>
      )}
      <div>
        <button type="button" className="button small ghost" onClick={onClose}>{fm.close}</button>
      </div>
    </div>
  );
}

function IssueLink({ issueId, status }: { issueId: string; status: string | null | undefined }) {
  return (
    <>
      <a
        className="link-button"
        href="#/issues"
        title={issueId}
        aria-label={m.issueLinkLabel(issueId)}
        onClick={(e) => {
          e.preventDefault();
          openIssue(issueId);
        }}
      >
        <code>{short(issueId)}</code>
      </a>
      {status !== undefined && status !== null && <> <Badge tone={statusTone(status)}>{statusLabel(status)}</Badge></>}
    </>
  );
}

export function CheckRunSection({ api, projectId, timezone, snapshot, startEnabled, resumeEnabled, rulesetEnabled, modelKey, userId, directory = EMPTY_DIRECTORY }: CheckRunSectionProps) {
  useSyncExternalStore(directory.subscribe, directory.getState, directory.getState);
  const canCreateIssue = directory.currentUserCan("issue.manage");
  const apiRef = useRef(api);
  apiRef.current = api;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const [controller, setController] = useState<CheckRunController | null>(null);
  useEffect(() => {
    const c = new CheckRunController({
      projectId,
      api: {
        shared: {
          startCheck: (...a) => apiRef.current.shared.startCheck(...a),
          getJob: (...a) => apiRef.current.shared.getJob(...a),
          cancelJob: (...a) => apiRef.current.shared.cancelJob(...a),
          getCheckRun: (...a) => apiRef.current.shared.getCheckRun(...a),
          listCheckRuns: (...a) => apiRef.current.shared.listCheckRuns(...a),
          listFindings: (...a) => apiRef.current.shared.listFindings(...a),
        },
      },
    });
    setController(c);
    return () => {
      c.dispose();
      setController(null);
    };
  }, [projectId]);

  // Mount and project/model change: drop the old run, then pick up an in-flight or latest one.
  useEffect(() => {
    if (controller === null) return;
    controller.reset();
    if (resumeEnabled) void controller.resume(snapshotRef.current?.id);
  }, [controller, modelKey, resumeEnabled]);

  const [ruleset, setRuleset] = useState<RulesetVersion | null>(null);
  const [rulesetFailed, setRulesetFailed] = useState(false);
  useEffect(() => {
    setRuleset(null);
    setRulesetFailed(false);
    if (!rulesetEnabled) return;
    let live = true;
    apiRef.current.shared
      .listRulesetVersions({ path: { projectId }, query: { limit: 1 } })
      .then((frame) => {
        if (!live) return;
        const first = "error" in frame ? undefined : frame.result.items[0];
        setRuleset(first ?? null);
        setRulesetFailed(first === undefined);
      })
      .catch(() => {
        if (live) setRulesetFailed(true);
      });
    return () => {
      live = false;
    };
  }, [projectId, rulesetEnabled]);

  const [empty] = useState(() => new CheckRunController({ projectId, api: apiRef.current }));
  const view = useSyncExternalStore(
    controller?.subscribe ?? empty.subscribe,
    controller?.getState ?? empty.getState,
    controller?.getState ?? empty.getState,
  );

  // The finding itself is kept (not looked up in the shown page), so the panel survives the findings reload after a create.
  const [issueTarget, setIssueTarget] = useState<CheckFinding | null>(null);
  useEffect(() => setIssueTarget(null), [projectId, modelKey, view.runId]);
  // Stable identity: IssueCreateForm rebuilds its controller (dropping typed values) when `api` changes.
  const [issueApi] = useState<IssueFromFindingApi>(() => ({
    shared: { createIssue: (...a) => apiRef.current.shared.createIssue(...a) },
  }));

  const busy = view.starting || view.loadingRuns || (view.jobState !== null && !(view.display?.terminal ?? false));
  const canStart = startEnabled && snapshot !== null && ruleset !== null && controller !== null && !busy;
  const run = view.run;
  const terminal = view.display?.terminal === true;
  const listed = view.runs.some((r) => r.id === view.runId);
  const runLabel = (r: CheckRun): string =>
    m.runOption(formatInZone(r.createdAt, timezone), checkRunMessages.jobState(r.state), r.coverage === null ? m.absent : String(r.coverage.elements.expected));
  let unlistedLabel = "";
  if (run !== null) unlistedLabel = runLabel(run);
  else if (view.runId !== null) unlistedLabel = m.currentRun;

  return (
    <Panel title={m.title} titleId="check-run-title">
      {snapshot === null && <p className="model-check-lead">{m.noSnapshot}</p>}
      {ruleset !== null && <p className="model-check-lead">{m.rulesetSummary(ruleset.title, ruleset.version)}</p>}
      {rulesetFailed && <p className="model-check-lead">{m.rulesetUnavailable}</p>}
      <div className="model-check-actions">
        <button
          type="button"
          className="button primary"
          disabled={!canStart}
          onClick={() => {
            if (snapshot !== null && ruleset !== null) void controller?.start(snapshot, ruleset.id);
          }}
        >
          {view.starting ? m.starting : m.start}
        </button>
      </div>
      <div className="stack">
        {view.error !== null && <Notice tone="red">{view.error}</Notice>}
        {view.jobState !== null && !terminal && (
          <div className="model-check-actions">
            <p role="status">
              <Badge tone={stateTone(view.jobState)}>{checkRunMessages.jobState(view.jobState)}</Badge> {m.progress(view.display?.progressPercent ?? 0)}
            </p>
            <button type="button" className="button small" disabled={!view.canCancel} onClick={() => void controller?.cancel()}>
              {m.cancel}
            </button>
          </div>
        )}
        {view.runs.length > 0 && (
          <div className="field">
            <label htmlFor="check-run-select">{m.runLabel}</label>
            <select id="check-run-select" value={view.runId ?? ""} onChange={(e) => void controller?.select(e.target.value)}>
              {/* A run started here is not in the listed runs; without its own option the select would show an older run. */}
              {!listed && <option value={view.runId ?? ""}>{unlistedLabel}</option>}
              {view.runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {runLabel(r)}
                </option>
              ))}
            </select>
          </div>
        )}
        {view.banner !== null && (
          // The banner is derived from jobState and stays an alert; Notice would demote the amber PARTIAL banner to a status.
          <div className={`note ${view.jobState === "PARTIAL" ? "amber" : "red"}`} role="alert">
            <Icon name="alert" />
            <div>{view.banner}</div>
          </div>
        )}
        {terminal && run !== null && (
          <>
            <div className="model-check-run-meta">
              <Badge tone={stateTone(run.state)}>{checkRunMessages.jobState(run.state)}</Badge>
              {run.coverage !== null && (
                <p>
                  {m.coverage(
                    run.coverage.elements.read,
                    run.coverage.elements.expected,
                    run.coverage.elements.unsupported,
                    run.coverage.elements.failed,
                    run.coverage.rules.notEvaluatedRows,
                  )}
                </p>
              )}
            </div>
            {view.zeroFailures && <Notice tone="blue">{m.zeroFailures}</Notice>}
            {run.ruleSummaries !== null && (
              <div className="table-scroll">
                <table className="data-table">
                  <caption>{m.summaryCaption}</caption>
                  <thead>
                    <tr>{m.summaryColumns.map((c) => <th key={c} scope="col">{c}</th>)}</tr>
                  </thead>
                  <tbody>
                    {run.ruleSummaries.map((s) => (
                      <tr key={s.ruleVersionId}>
                        <th scope="row">{s.title}</th>
                        <td>{s.pass}</td>
                        <td>{s.fail}</td>
                        <td>{s.notApplicable}</td>
                        <td>{s.notEvaluated}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="field model-check-filter">
              <label htmlFor="check-run-status">{m.statusFilter}</label>
              <select
                id="check-run-status"
                value={view.statusFilter}
                onChange={(e) => controller?.setStatusFilter(e.target.value as StatusFilter)}
              >
                <option value="all">{m.filterAll}</option>
                <option value="FAIL">{m.filterFail}</option>
                <option value="NOT_EVALUATED">{m.filterNotEvaluated}</option>
              </select>
            </div>
            {view.findings.length > 0 ? (
              <div className="table-scroll">
                <table className="data-table">
                  <caption>{m.findingsCaption}</caption>
                  <thead>
                    <tr>{m.findingColumns.map((c) => <th key={c} scope="col">{c}</th>)}</tr>
                  </thead>
                  <tbody>
                    {view.findings.map((f) => (
                      <tr key={f.id}>
                        <td>{f.ruleId ?? f.ruleVersionId}</td>
                        <td title={f.elementUniqueId}><code>{f.elementUniqueId === undefined ? m.absent : short(f.elementUniqueId)}</code></td>
                        <td>{actualText(f)}</td>
                        <td>{f.expected === null ? m.absent : String(f.expected)}</td>
                        <td>{findingReasonText(f.reason)}</td>
                        <td>
                          {(f.relatedUniqueIds ?? []).map((u) => (
                            <code key={u} title={u}>{short(u)} </code>
                          ))}
                        </td>
                        <td>
                          {f.issueId === null || f.issueId === undefined ? (
                            m.absent
                          ) : (
                            <IssueLink issueId={f.issueId} status={f.issueStatus} />
                          )}
                          {f.status === "FAIL" && snapshot !== null && canCreateIssue && (
                            <>
                              {" "}
                              <button
                                type="button"
                                className="button small"
                                aria-label={fm.buttonLabel(f.ruleId ?? f.ruleVersionId)}
                                onClick={() => setIssueTarget(f)}
                              >
                                {fm.button}
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              !view.loadingFindings && <EmptyState title={m.noFindings} />
            )}
            {issueTarget !== null && run !== null && snapshot !== null && (
              <Panel title={fm.panelTitle}>
                <FindingIssuePanel
                  key={issueTarget.id}
                  api={issueApi}
                  projectId={projectId}
                  userId={userId}
                  finding={issueTarget}
                  run={run}
                  bindingId={snapshot.bindingId}
                  directory={directory}
                  onCreated={() => void controller?.reloadFindings()}
                  onClose={() => setIssueTarget(null)}
                />
              </Panel>
            )}
            {view.loadingFindings && <p role="status">{m.loading}</p>}
            {view.nextCursor !== null && (
              <div className="table-bottom">
                <button type="button" className="button small" disabled={view.loadingFindings} onClick={() => void controller?.loadMore()}>
                  {m.loadMore}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { formatInZone } from "../format-time.js";
import {
  CheckRunController,
  type CheckFinding,
  type CheckRun,
  type CheckRunApi,
  type CheckSnapshot,
  type StatusFilter,
} from "./check-run-controller.js";
import { checkRunMessages, checkRunSectionMessages as m, findingReasonText } from "./check-run-messages.js";

type RulesetVersion = BridgeResult<"shared.listRulesetVersions">["items"][number];

export interface CheckRunSectionProps {
  api: { shared: CheckRunApi["shared"] & Pick<BridgeApi["shared"], "listRulesetVersions"> };
  projectId: string;
  timezone: string;
  /** Published server snapshot; null until publish succeeded. */
  snapshot: CheckSnapshot | null;
  startEnabled: boolean;
  resumeEnabled: boolean;
  rulesetEnabled: boolean;
  /** Changes with the picked model: drops the shown run. */
  modelKey: string | null;
}

function actualText(f: CheckFinding): string {
  return f.actual === null ? m.absent : String(f.actual);
}

const short = (id: string): string => (id.length > 12 ? `${id.slice(0, 12)}…` : id);

export function CheckRunSection({ api, projectId, timezone, snapshot, startEnabled, resumeEnabled, rulesetEnabled, modelKey }: CheckRunSectionProps) {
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
    <section aria-labelledby="check-run-title">
      <h3 id="check-run-title">{m.title}</h3>
      {snapshot === null && <p>{m.noSnapshot}</p>}
      {ruleset !== null && <p>{m.rulesetSummary(ruleset.title, ruleset.version)}</p>}
      {rulesetFailed && <p>{m.rulesetUnavailable}</p>}
      <button
        type="button"
        disabled={!canStart}
        onClick={() => {
          if (snapshot !== null && ruleset !== null) void controller?.start(snapshot, ruleset.id);
        }}
      >
        {view.starting ? m.starting : m.start}
      </button>
      {view.error !== null && <p role="alert">{view.error}</p>}
      {view.jobState !== null && !terminal && (
        <div>
          <p role="status">
            {checkRunMessages.jobState(view.jobState)} {m.progress(view.display?.progressPercent ?? 0)}
          </p>
          <button type="button" disabled={!view.canCancel} onClick={() => void controller?.cancel()}>
            {m.cancel}
          </button>
        </div>
      )}
      {view.runs.length > 0 && (
        <div>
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
      {view.banner !== null && <p role="alert">{view.banner}</p>}
      {terminal && run !== null && (
        <div>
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
          {view.zeroFailures && <p role="status">{m.zeroFailures}</p>}
          {run.ruleSummaries !== null && (
            <table>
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
          )}
          <div>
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
            <table>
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
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            !view.loadingFindings && <p>{m.noFindings}</p>
          )}
          {view.loadingFindings && <p role="status">{m.loading}</p>}
          {view.nextCursor !== null && (
            <button type="button" disabled={view.loadingFindings} onClick={() => void controller?.loadMore()}>
              {m.loadMore}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

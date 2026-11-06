import { useState } from "react";
import { flushSync } from "react-dom";
import { evaluateRuleset, type EvaluateResult, type FindingStatus, type Ruleset } from "@mach-bim/check-core";
import { BASELINE_RULESET } from "./model-rules-baseline.js";
import { modelRulesMessages as m } from "./model-rules-messages.js";
import { snapshotMessages as sm } from "./snapshot-messages.js";
import type { SnapshotView } from "./snapshot-controller.js";
import { SNAPSHOT_PAGE_SIZE, UNIQUE_ID_CHARS } from "./snapshot-result.js";

type DoneView = Extract<SnapshotView, { kind: "DONE" }>;
const STATUSES: readonly FindingStatus[] = ["PASS", "FAIL", "NOT_APPLICABLE", "NOT_EVALUATED"];
const ALL = "";

export interface ModelRulesSectionProps {
  view: SnapshotView;
  fields: readonly string[];
  running: boolean;
  ruleset?: Ruleset;
  now?: () => number;
}

const pad = (n: number): string => String(n).padStart(2, "0");
const hhmm = (ms: number): string => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function actualText(actual: unknown): string {
  if (actual === null) return m.nullValue;
  if (typeof actual === "object" && actual !== null && "absent" in actual) return m.missingParameter;
  return String(actual);
}

interface Computed {
  view: DoneView;
  result: EvaluateResult;
  seq: number;
}

export function ModelRulesSection({ view, fields, running, ruleset = BASELINE_RULESET, now = Date.now }: ModelRulesSectionProps) {
  const [seen, setSeen] = useState<{ view: SnapshotView; time: string } | null>(null);
  const [computed, setComputed] = useState<Computed | null>(null);
  const [checking, setChecking] = useState(false);
  const [paging, setPaging] = useState<{ view: SnapshotView; page: number; rule: string }>({ view, page: 1, rule: ALL });

  const visible = view.kind === "DONE" && (view.state === "COMPLETE" || view.state === "PARTIAL");
  let time = seen?.time ?? "";
  if (seen === null || seen.view !== view) {
    time = visible ? hhmm(now()) : "";
    setSeen({ view, time });
    setComputed(null);
    setPaging({ view, page: 1, rule: ALL });
  }

  if (!visible) return null;
  const snapshotState = view.state;
  if (snapshotState !== "COMPLETE" && snapshotState !== "PARTIAL") return null;

  const current = computed !== null && computed.view === view ? computed : null;
  const run = () => {
    if (running || checking) return;
    // Commit the disabled state before the synchronous evaluator occupies the renderer.
    flushSync(() => setChecking(true));
    try {
      const result = evaluateRuleset(
        ruleset,
        { snapshotState, fields, coverage: view.coverage, elements: view.elements },
        { now },
      );
      setComputed({ view, result, seq: (computed?.seq ?? 0) + 1 });
      setPaging({ view, page: 1, rule: ALL });
    } finally {
      setChecking(false);
    }
  };

  const sameView = paging.view === view;
  const rule = sameView ? paging.rule : ALL;
  const page0 = sameView ? paging.page : 1;
  const titles = new Map(ruleset.rules.map((r) => [r.ruleId, r.title]));
  const fails = current === null ? [] : current.result.rows.filter((r) => r.status === "FAIL" && (rule === ALL || r.ruleId === rule));
  const total = Math.max(1, Math.ceil(fails.length / SNAPSHOT_PAGE_SIZE));
  const page = Math.min(page0, total);
  const rows = fails.slice((page - 1) * SNAPSHOT_PAGE_SIZE, page * SNAPSHOT_PAGE_SIZE);
  const go = (next: number, nextRule: string = rule) => setPaging({ view, page: next, rule: nextRule });

  const res = current?.result;
  const evaluated = res?.coverage.rules.evaluatedRows ?? 0;
  const anyFail = res?.rows.some((r) => r.status === "FAIL") ?? false;

  return (
    <section aria-labelledby="model-rules-title">
      <h2 id="model-rules-title">{m.sectionTitle}</h2>
      <p>{m.rulesetSummary(ruleset.title, ruleset.version, ruleset.rules.length)}</p>
      <details>
        <summary>{m.ruleList}</summary>
        <ul>
          {ruleset.rules.map((r) => (
            <li key={r.ruleId}>{r.title}</li>
          ))}
        </ul>
      </details>
      <button type="button" disabled={running || checking} onClick={run}>{m.run}</button>
      <div aria-live="polite" role="status">
        {current === null ? "" : m.checkAnnouncement(current.seq)}
      </div>
      {current !== null && res !== undefined && (
        <>
          <p>{m.localBanner(time)}</p>
          {res.run.status === "PARTIAL" && <p>{m.partialBanner(res.run.reasons)}</p>}
          {evaluated === 0 ? (
            <p>{m.noneEvaluated}</p>
          ) : (
            !anyFail && <p>{m.noFailures(evaluated)}</p>
          )}
          <table>
            <caption>{m.summaryCaption}</caption>
            <thead>
              <tr>
                <th scope="col">{m.ruleHeader}</th>
                <th scope="col">{m.severityHeader}</th>
                {STATUSES.map((s) => (
                  <th scope="col" key={s}>{m.statusHeaders[s]}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {res.summary.map((s) => (
                <tr key={s.ruleId}>
                  <th scope="row">{s.title}</th>
                  <td>{m.severityText[s.severity]}</td>
                  {STATUSES.map((st) => (
                    <td key={st}>{s.counts[st]}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {anyFail && (
            <>
              <label>
                {m.ruleFilter}{" "}
                <select value={rule} onChange={(e) => go(1, e.target.value)}>
                  <option value={ALL}>{m.filterAll}</option>
                  {ruleset.rules.map((r) => (
                    <option key={r.ruleId} value={r.ruleId}>{r.title}</option>
                  ))}
                </select>
              </label>
              <table>
                <caption>{m.failuresCaption}</caption>
                <thead>
                  <tr>
                    <th scope="col">{m.ruleHeader}</th>
                    <th scope="col">{sm.uniqueIdHeader}</th>
                    <th scope="col">{m.actualHeader}</th>
                    <th scope="col">{m.expectedHeader}</th>
                    <th scope="col">{m.relatedIdsHeader}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={`${r.ruleId}:${r.uniqueId}:${i}`}>
                      <td>{titles.get(r.ruleId) ?? r.ruleId}</td>
                      <td title={r.uniqueId}><code>{r.uniqueId.slice(0, UNIQUE_ID_CHARS)}</code></td>
                      <td>{actualText(r.actual)}</td>
                      <td>{m.expectedText(r.expected)}</td>
                      <td>
                        {(r.relatedUniqueIds ?? []).map((u) => (
                          <code key={u} title={u}>{u.slice(0, UNIQUE_ID_CHARS)} </code>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div>
                <button type="button" disabled={page <= 1} onClick={() => go(page - 1)}>{sm.prev}</button>
                <span>{sm.page(page, total)}</span>
                <button type="button" disabled={page >= total} onClick={() => go(page + 1)}>{sm.next}</button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

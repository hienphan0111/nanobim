// shortcut: no export/persist; snapshot upload and evidence come with model-check rules (P3).
import { useState } from "react";
import { snapshotErrorMessage, snapshotMessages as m } from "./snapshot-messages.js";
import { Notice } from "../ui/components.js";
import type { SnapshotElement, SnapshotView } from "./snapshot-controller.js";

export const SNAPSHOT_PAGE_SIZE = 100;
export const UNIQUE_ID_CHARS = 12;

/** Strip namespace and version; preserve raw TypeIds without a namespace or usable label. */
export function formatUnit(unit: string): string {
  const separator = unit.lastIndexOf(":");
  if (separator === -1) return unit;
  const last = unit.slice(separator + 1);
  const label = last.replace(/-\d[\w.]*$/, "");
  return label === "" ? unit : label;
}

export function formatNumberWithUnit(value: number, unit?: string): string {
  return unit === undefined || unit === "" ? String(value) : `${String(value)} ${formatUnit(unit)}`;
}

function Cell({ element, field }: { element: SnapshotElement; field: string }) {
  const parameter = element.parameters.find((p) => p.parameterIdentity === field);
  if (parameter === undefined) return <td title={m.missingParameter} />;
  const { value, unit } = parameter;
  if (value === null) return <td>{m.nullValue}</td>;
  if (typeof value === "number") return <td>{formatNumberWithUnit(value, unit)}</td>;
  return <td>{String(value)}</td>;
}

type DoneView = Extract<SnapshotView, { kind: "DONE" }>;

function banner(view: DoneView): string {
  const { read, expected, failed } = view.coverage;
  switch (view.state) {
    case "COMPLETE":
      return m.complete(read);
    case "PARTIAL":
      return m.partial(read, expected, failed);
    case "STALE":
      return m.stale;
    case "FAILED":
      return m.failed;
  }
}

const BANNER_TONE: Record<DoneView["state"], "blue" | "amber" | "red"> = {
  COMPLETE: "blue",
  PARTIAL: "amber",
  STALE: "amber",
  FAILED: "red",
};

function DoneBody({ view, fields }: { view: DoneView; fields: readonly string[] }) {
  const [paging, setPaging] = useState({ view, page: 1 });
  const page = paging.view === view ? paging.page : 1;
  const showTable = view.state === "COMPLETE" || view.state === "PARTIAL";
  const total = Math.max(1, Math.ceil(view.elements.length / SNAPSHOT_PAGE_SIZE));
  const go = (next: number) => setPaging({ view, page: next });
  const rows = view.elements.slice((page - 1) * SNAPSHOT_PAGE_SIZE, page * SNAPSHOT_PAGE_SIZE);
  return (
    <>
      <p className="snapshot-meta">{m.metadata(view.epochStart, view.epochEnd, view.coverage)}</p>
      {showTable && (
        <>
          <div className="table-scroll">
          <table className="data-table">
            <caption>{m.tableCaption}</caption>
            <thead>
              <tr>
                <th scope="col">{m.uniqueIdHeader}</th>
                {fields.map((f) => (
                  <th scope="col" key={f}>{f}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((el, i) => (
                <tr key={`${el.uniqueId}:${i}`}>
                  <th scope="row" title={el.uniqueId}>
                    <code>{el.uniqueId.slice(0, UNIQUE_ID_CHARS)}</code>
                  </th>
                  {fields.map((f) => (
                    <Cell key={f} element={el} field={f} />
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <div className="table-bottom">
            <button type="button" className="button small" disabled={page <= 1} onClick={() => go(page - 1)}>{m.prev}</button>
            <span>{m.page(page, total)}</span>
            <button type="button" className="button small" disabled={page >= total} onClick={() => go(page + 1)}>{m.next}</button>
          </div>
        </>
      )}
    </>
  );
}

function Announcement({ view }: { view: SnapshotView }) {
  switch (view.kind) {
    case "IDLE":
      return null;
    case "STARTING":
      return <Notice tone="blue">{m.starting}</Notice>;
    case "READING":
      return <Notice tone="blue">{m.running}</Notice>;
    case "DONE":
      return <Notice tone={BANNER_TONE[view.state]}>{banner(view)}</Notice>;
    case "ERROR":
      return <Notice tone="red">{snapshotErrorMessage(view.errorKind)}</Notice>;
  }
}

export function SnapshotResultView({ view, fields, published = false }: {
  view: SnapshotView;
  fields: readonly string[];
  published?: boolean;
}) {
  const progress = view.kind === "STARTING" || view.kind === "READING";
  const read = view.kind === "READING" ? view.read : 0;
  const expected = view.kind === "READING" ? view.expected : 0;
  return (
    <section className="snapshot-result">
      {!published && view.kind === "DONE" && (view.state === "COMPLETE" || view.state === "PARTIAL") && (
        <Notice tone="blue">{m.localSnapshot}</Notice>
      )}
      <div aria-live="polite" role="status" data-state={view.kind === "DONE" ? view.state : view.kind}>
        <Announcement view={view} />
      </div>
      {progress && (
        <div className="snapshot-progress">
          <div role="progressbar" aria-label={m.running} aria-valuemin={0} aria-valuenow={read} aria-valuemax={expected} />
          <p>{expected === 0 ? m.preparing : m.reading(read, expected)}</p>
        </div>
      )}
      {view.kind === "DONE" && <DoneBody view={view} fields={fields} />}
    </section>
  );
}

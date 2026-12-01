import { useSyncExternalStore } from "react";
import type { ChangedBy } from "@mach-bim/issue-core";
import { EDIT_SEVERITIES, type EditField, type IssueEditController, type EditSeverity } from "./issue-edit-controller.js";
import { Notice } from "../ui/components.js";
import "./issue-detail.css";
import { issueEditMessages as m } from "./issue-edit-messages.js";
import { formatDueDate } from "./issue-list.js";

const CHANGED_BY: Readonly<Record<ChangedBy, string>> = {
  server: m.conflictServerOnly,
  local: m.conflictLocalOnly,
  both: m.conflictBoth,
};

/** Display text of a raw draft/server value in the conflict list. */
function conflictValue(field: EditField, value: string): string {
  if (value === "") return m.conflictEmpty;
  if (field === "dueDate") return formatDueDate(value);
  return field === "severity" ? (m.severities[value] ?? value) : value;
}

export function IssueEditForm({
  controller,
  canEdit,
  blocked = false,
}: {
  controller: IssueEditController;
  /** False while loading, without an ETag, or when the issue is CLOSED. */
  canEdit: boolean;
  /** Offline decision for ISSUE_MUTATION is "not allowed". */
  blocked?: boolean;
}) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const err = (path: string) => s.fieldErrors[path];
  const describe = (path: string) => (err(path) === undefined ? undefined : `issue-edit-error-${path.slice(1)}`);
  const errorText = (path: string) =>
    err(path) === undefined ? null : (
      <p id={describe(path)} className="field-error" role="alert">{err(path)}</p>
    );
  return (
    <>
      {!s.open && canEdit && (
        <div className="issue-actions">
          <button type="button" className="button small" onClick={() => controller.openForm()}>{m.open}</button>
        </div>
      )}
      {!s.open && s.message !== null && <Notice tone="red">{s.message}</Notice>}
      {s.open && (
        <form
          className="issue-section"
          aria-label={m.title}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void controller.submit();
          }}
        >
          <h3>{m.title}</h3>
          <label className="field">
            {m.fieldTitle}
            <input
              type="text"
              value={s.values.title}
              disabled={s.submitting || s.conflict !== null}
              aria-invalid={err("/title") !== undefined}
              aria-describedby={describe("/title")}
              onChange={(e) => controller.edit({ title: e.target.value })}
            />
          </label>
          {errorText("/title")}
          <label className="field">
            {m.fieldDescription}
            <textarea
              value={s.values.description}
              disabled={s.submitting || s.conflict !== null}
              aria-invalid={err("/description") !== undefined}
              aria-describedby={describe("/description")}
              onChange={(e) => controller.edit({ description: e.target.value })}
            />
          </label>
          {errorText("/description")}
          <label className="field">
            {m.fieldSeverity}
            <select
              value={s.values.severity}
              disabled={s.submitting || s.conflict !== null}
              aria-invalid={err("/severity") !== undefined}
              aria-describedby={describe("/severity")}
              onChange={(e) => controller.edit({ severity: e.target.value as EditSeverity })}
            >
              {EDIT_SEVERITIES.map((v) => (
                <option key={v} value={v}>{m.severities[v]}</option>
              ))}
            </select>
          </label>
          {errorText("/severity")}
          <label className="field">
            {m.fieldDueDate}
            <input
              type="date"
              value={s.values.dueDate}
              disabled={s.submitting || s.conflict !== null}
              aria-invalid={err("/dueDate") !== undefined}
              aria-describedby={describe("/dueDate")}
              onChange={(e) => controller.edit({ dueDate: e.target.value })}
            />
          </label>
          {errorText("/dueDate")}
          {s.conflict !== null && (
            <div className="issue-conflict" role="alert">
              <Notice tone={s.conflict.closed ? "red" : "amber"}>{s.conflict.closed ? m.closedReadonly : m.conflictTitle}</Notice>
              {!s.conflict.closed && s.conflict.fields.length === 0 && <p>{m.conflictNoDiff}</p>}
              {!s.conflict.closed && s.conflict.fields.length > 0 && (
                <dl className="issue-conflict-fields">
                  {s.conflict.fields.map((f) => (
                    <div key={f.field} data-field={f.field}>
                      <dt>{m.conflictFields[f.field]} — {CHANGED_BY[f.changedBy]}</dt>
                      <dd className="conflict-local">{m.conflictMine}: {conflictValue(f.field, f.local)}</dd>
                      <dd className="conflict-server">{m.conflictTheirs}: {conflictValue(f.field, f.server)}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}
          {blocked && <Notice tone="amber">{m.offline}</Notice>}
          {s.message !== null && <Notice tone="red">{s.message}</Notice>}
          <div className="issue-actions">
            {s.conflict !== null ? (
              !s.conflict.closed && (
                <>
                  <button type="button" className="button" disabled={s.submitting} onClick={() => controller.useServer()}>{m.useServer}</button>
                  <button type="button" className="button primary" disabled={s.submitting || !canEdit || blocked} onClick={() => void controller.keepMine()}>{m.keepMine}</button>
                </>
              )
            ) : (
            <button type="submit" className="button primary" disabled={s.submitting || !canEdit || blocked}>
              {s.submitting ? m.submitting : m.submit}
            </button>
            )}
            <button type="button" className="button" disabled={s.submitting} onClick={() => controller.cancel()}>{m.cancel}</button>
          </div>
        </form>
      )}
    </>
  );
}

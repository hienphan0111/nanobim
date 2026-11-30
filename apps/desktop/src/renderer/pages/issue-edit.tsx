import { useSyncExternalStore } from "react";
import { EDIT_SEVERITIES, type IssueEditController, type EditSeverity } from "./issue-edit-controller.js";
import { Notice } from "../ui/components.js";
import "./issue-detail.css";
import { issueEditMessages as m } from "./issue-edit-messages.js";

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
              disabled={s.submitting}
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
              disabled={s.submitting}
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
              disabled={s.submitting}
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
              type="text"
              value={s.values.dueDate}
              placeholder="YYYY-MM-DD"
              disabled={s.submitting}
              aria-invalid={err("/dueDate") !== undefined}
              aria-describedby={describe("/dueDate")}
              onChange={(e) => controller.edit({ dueDate: e.target.value })}
            />
          </label>
          {errorText("/dueDate")}
          {blocked && <Notice tone="amber">{m.offline}</Notice>}
          {s.message !== null && <Notice tone="red">{s.message}</Notice>}
          <div className="issue-actions">
            <button type="submit" className="button primary" disabled={s.submitting || !canEdit || blocked}>
              {s.submitting ? m.submitting : m.submit}
            </button>
            <button type="button" className="button" disabled={s.submitting} onClick={() => controller.cancel()}>{m.cancel}</button>
          </div>
        </form>
      )}
    </>
  );
}

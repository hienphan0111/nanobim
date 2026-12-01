import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import {
  CREATE_SEVERITIES,
  IssueCreateController,
  type IssueCreateValues,
  type IssueCreateApi,
} from "./issue-create-controller.js";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import { Notice } from "../ui/components.js";
import "./issue-detail.css";
import { issueCreateMessages as m } from "./issue-create-messages.js";

export function IssueCreateForm({
  api,
  projectId,
  userId,
  onCreated,
  onCancel,
  offlineDecision,
  fixedSource,
  onSubmit,
  busy = false,
  initialValues,
}: {
  api: IssueCreateApi;
  projectId: string;
  userId: string | null;
  onCreated: () => void;
  onCancel: () => void;
  offlineDecision?: OfflineDecision;
  /** When given, the source is fixed by the caller: no source choice, `onSubmit` replaces createIssue. */
  fixedSource?: { kind: "MODEL" };
  onSubmit?: (values: IssueCreateValues) => void | Promise<void>;
  /** Disables submit while the caller's own run is in progress. */
  busy?: boolean;
  /** Prefill, read only when the form mounts. */
  initialValues?: Partial<IssueCreateValues>;
}) {
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const fixed = fixedSource !== undefined;
  const initialRef = useRef(initialValues);
  const [controller, setController] = useState<IssueCreateController | null>(null);
  useEffect(() => {
    const c = new IssueCreateController(api, projectId, userId, onCreated, undefined, canSubmit,
      fixed ? (values) => onSubmitRef.current?.(values) : undefined, initialRef.current,
    );
    setController(c);
    return () => c.dispose();
    // onCreated is captured once per form instance (the list page remounts it per open).
  }, [api, projectId, userId, canSubmit, fixed]);
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <FormContent controller={controller} onCancel={onCancel} blocked={blocked} fixed={fixed} busy={busy} />;
}

function FormContent({ controller, onCancel, blocked, fixed, busy }: {
  controller: IssueCreateController;
  onCancel: () => void;
  blocked: boolean;
  fixed: boolean;
  busy: boolean;
}) {
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (fixed) titleRef.current?.focus();
  }, [fixed]);
  const { values, fieldErrors, submitting, error } = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  const err = (path: string) =>
    fieldErrors[path] === undefined ? null : <Notice tone="red">{m.fieldErrors[path] ?? m.invalidField}</Notice>;
  return (
    <form
      className="issue-create-form panel"
      aria-label={m.title}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <h2>{m.title}</h2>
      <div className="form-grid">
      <label className="field wide">
        {m.fieldTitle}
        <input ref={titleRef} value={values.title} onChange={(e) => controller.setField("title", e.target.value)} />
      </label>
      {err("/title")}
      <label className="field wide">
        {m.fieldDescription}
        <textarea value={values.description} onChange={(e) => controller.setField("description", e.target.value)} />
      </label>
      {err("/description")}
      <label className="field">
        {m.fieldSeverity}
        <select
          value={values.severity}
          onChange={(e) => {
            const s = CREATE_SEVERITIES.find((x) => x === e.target.value);
            if (s !== undefined) controller.setField("severity", s);
          }}
        >
          {CREATE_SEVERITIES.map((s) => (
            <option key={s} value={s}>{m.severities[s]}</option>
          ))}
        </select>
      </label>
      {err("/severity")}
      <label className="field">
        {m.fieldAssignee}
        <input value={values.assigneeId} onChange={(e) => controller.setField("assigneeId", e.target.value)} />
      </label>
      {err("/assigneeId")}
      <label className="field">
        {m.fieldDueDate}
        <input value={values.dueDate} placeholder="YYYY-MM-DD" onChange={(e) => controller.setField("dueDate", e.target.value)} />
      </label>
      {err("/dueDate")}
      {error !== null && <Notice tone="red">{m.requestFailed} ({error})</Notice>}
      {blocked && <Notice tone="amber">{m.offline}</Notice>}
      </div>
      <div className="button-row">
        <button type="submit" className="button primary" disabled={submitting || blocked || busy}>{submitting ? m.submitting : m.submit}</button>
        {!fixed && <button type="button" className="button ghost" onClick={onCancel}>{m.cancel}</button>}
      </div>
    </form>
  );
}

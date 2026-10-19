import { useEffect, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import {
  CREATE_SEVERITIES,
  IssueCreateController,
  type IssueCreateApi,
} from "./issue-create-controller.js";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import { issueCreateMessages as m } from "./issue-create-messages.js";

export function IssueCreateForm({
  api,
  projectId,
  userId,
  onCreated,
  onCancel,
  offlineDecision,
}: {
  api: IssueCreateApi;
  projectId: string;
  userId: string | null;
  onCreated: () => void;
  onCancel: () => void;
  offlineDecision?: OfflineDecision;
}) {
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const [controller, setController] = useState<IssueCreateController | null>(null);
  useEffect(() => {
    const c = new IssueCreateController(api, projectId, userId, onCreated, undefined, canSubmit);
    setController(c);
    return () => c.dispose();
    // onCreated is captured once per form instance (the list page remounts it per open).
  }, [api, projectId, userId, canSubmit]);
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <FormContent controller={controller} onCancel={onCancel} blocked={blocked} />;
}

function FormContent({ controller, onCancel, blocked }: { controller: IssueCreateController; onCancel: () => void; blocked: boolean }) {
  const { values, fieldErrors, submitting, error } = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  const err = (path: string) =>
    fieldErrors[path] === undefined ? null : <p role="alert">{m.fieldErrors[path] ?? m.invalidField}</p>;
  return (
    <form
      aria-label={m.title}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <h3>{m.title}</h3>
      <label>
        {m.fieldTitle}
        <input value={values.title} onChange={(e) => controller.setField("title", e.target.value)} />
      </label>
      {err("/title")}
      <label>
        {m.fieldDescription}
        <textarea value={values.description} onChange={(e) => controller.setField("description", e.target.value)} />
      </label>
      {err("/description")}
      <label>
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
      <label>
        {m.fieldAssignee}
        <input value={values.assigneeId} onChange={(e) => controller.setField("assigneeId", e.target.value)} />
      </label>
      {err("/assigneeId")}
      <label>
        {m.fieldDueDate}
        <input value={values.dueDate} placeholder="YYYY-MM-DD" onChange={(e) => controller.setField("dueDate", e.target.value)} />
      </label>
      {err("/dueDate")}
      {error !== null && <p role="alert">{m.requestFailed} ({error})</p>}
      {blocked && <p role="status">{m.offline}</p>}
      <button type="submit" disabled={submitting || blocked}>{submitting ? m.submitting : m.submit}</button>
      <button type="button" onClick={onCancel}>{m.cancel}</button>
    </form>
  );
}

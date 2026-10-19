import { useSyncExternalStore } from "react";
import {
  TRANSITION_ACTIONS,
  type IssueTransitionController,
  type TransitionAction,
} from "./issue-transition-controller.js";
import { issueTransitionMessages as m } from "./issue-transition-messages.js";

export function IssueTransitionForm({
  controller,
  canSubmit,
  blocked = false,
}: {
  controller: IssueTransitionController;
  /** False while the detail is loading or its last read carried no ETag (the panel explains the latter). */
  canSubmit: boolean;
  /** Offline decision for ISSUE_MUTATION is "not allowed". */
  blocked?: boolean;
}) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const fieldError = (path: string) =>
    Object.keys(s.fieldErrors).some((p) => p === path || p.endsWith(`/${path}`) || p === `/${path}`);
  return (
    <form
      aria-label={m.title}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <h4>{m.title}</h4>
      <label>
        {m.action}
        <select
          value={s.action}
          disabled={s.submitting}
          onChange={(e) => controller.edit({ action: e.target.value as TransitionAction })}
        >
          {TRANSITION_ACTIONS.map((a) => (
            <option key={a} value={a}>{m.actions[a]}</option>
          ))}
        </select>
      </label>
      <label>
        {m.note}
        <textarea value={s.note} disabled={s.submitting} onChange={(e) => controller.edit({ note: e.target.value })} />
      </label>
      {fieldError("note") && <p role="alert">{m.note}: {m.fieldInvalid}</p>}
      {s.action === "REASSIGN" && (
        <>
          <label>
            {m.newAssigneeId}
            <input
              type="text"
              value={s.newAssigneeId}
              disabled={s.submitting}
              onChange={(e) => controller.edit({ newAssigneeId: e.target.value })}
            />
          </label>
          {fieldError("newAssigneeId") && <p role="alert">{m.newAssigneeId}: {m.fieldInvalid}</p>}
        </>
      )}
      {blocked && <p role="status">{m.offline}</p>}
      <button type="submit" disabled={s.submitting || !canSubmit || blocked}>
        {s.submitting ? m.submitting : m.submit}
      </button>
      {s.failure !== null && (
        <p role="alert">
          {s.failure.messageKey === "requestFailed" ? m.requestFailed : m.errors[s.failure.messageKey]}
          {s.failure.code !== null && ` (${s.failure.code})`}
        </p>
      )}
      {s.failure?.conflict === true && (
        <button type="button" onClick={() => void controller.reload()}>{m.reload}</button>
      )}
    </form>
  );
}

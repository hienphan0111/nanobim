import { useSyncExternalStore } from "react";
import {
  TRANSITION_ACTIONS,
  type IssueTransitionController,
  type TransitionAction,
} from "./issue-transition-controller.js";
import { Notice } from "../ui/components.js";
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
      className="issue-section"
      aria-label={m.title}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <h3>{m.title}</h3>
      <label className="field">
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
      <label className="field">
        {m.note}
        <textarea value={s.note} disabled={s.submitting} onChange={(e) => controller.edit({ note: e.target.value })} />
      </label>
      {fieldError("note") && <Notice tone="red">{m.note}: {m.fieldInvalid}</Notice>}
      {s.action === "REASSIGN" && (
        <>
          <label className="field">
            {m.newAssigneeId}
            <input
              type="text"
              value={s.newAssigneeId}
              disabled={s.submitting}
              onChange={(e) => controller.edit({ newAssigneeId: e.target.value })}
            />
          </label>
          {fieldError("newAssigneeId") && <Notice tone="red">{m.newAssigneeId}: {m.fieldInvalid}</Notice>}
        </>
      )}
      {blocked && <Notice tone="amber">{m.offline}</Notice>}
      <button type="submit" className="button primary" disabled={s.submitting || !canSubmit || blocked}>
        {s.submitting ? m.submitting : m.submit}
      </button>
      {s.failure !== null && (
        <Notice tone="red">
          {s.failure.messageKey === "requestFailed" ? m.requestFailed : m.errors[s.failure.messageKey]}
          {s.failure.code !== null && ` (${s.failure.code})`}
        </Notice>
      )}
      {s.failure?.conflict === true && (
        <button type="button" className="button small" onClick={() => void controller.reload()}>{m.reload}</button>
      )}
    </form>
  );
}

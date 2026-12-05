import { useSyncExternalStore } from "react";
import { mapServerPointer, transitionFormSpec } from "@mach-bim/issue-core";
import {
  type IssueTransitionController,
  type TransitionAction,
} from "./issue-transition-controller.js";
import { Notice } from "../ui/components.js";
import { EMPTY_DIRECTORY, type MemberDirectory } from "./member-directory.js";
import { issueTransitionMessages as m } from "./issue-transition-messages.js";
import { severityLabel } from "./issue-list.js";

const KNOWN: ReadonlySet<string> = new Set(Object.keys(m.actions));

/** The slice of the issue the forms show. */
export interface TransitionIssueView {
  allowedActions: readonly string[];
  assigneeId?: string | null;
  severity?: string;
}

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function IssueTransitionForm({
  controller,
  issue,
  canSubmit,
  blocked = false,
  directory = EMPTY_DIRECTORY,
  hasEvidence = false,
}: {
  controller: IssueTransitionController;
  issue: TransitionIssueView;
  /** False while the detail is loading or its last read carried no ETag (the panel explains the latter). */
  canSubmit: boolean;
  /** Offline decision for ISSUE_MUTATION is "not allowed". */
  blocked?: boolean;
  directory?: MemberDirectory;
  /** Whether images can be attached (the bridge is available). */
  hasEvidence?: boolean;
}) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const dir = useSyncExternalStore(directory.subscribe, directory.getState, directory.getState);
  const allowed = (issue.allowedActions ?? []).filter((a): a is TransitionAction => KNOWN.has(a));
  if (allowed.length === 0) return null;

  const fields = new Set(Object.keys(s.fieldErrors).map(mapServerPointer));
  const clientCode = (field: string): string | undefined =>
    Object.entries(s.fieldErrors).find(([p]) => mapServerPointer(p) === field)?.[1];
  const action = s.open && allowed.includes(s.action) ? s.action : null;
  const spec = action === null ? null : transitionFormSpec(action);
  const disabled = s.submitting || !canSubmit || blocked;
  const members = dir.loaded ? directory.assignableMembers().filter((x) => x.userId !== issue.assigneeId) : null;
  const noteLabel = action === "REOPEN" || action === "REASSIGN" ? m.reason : m.note;

  return (
    <section className="issue-section" aria-label={m.title}>
      <h3>{m.title}</h3>
      <div className="button-row">
        {allowed.map((a) => (
          <button
            key={a}
            type="button"
            className={`button${a === action ? " primary" : ""}`}
            disabled={disabled || s.uploading}
            onClick={() => controller.choose(a)}
          >
            {m.actions[a]}
          </button>
        ))}
      </div>
      {action !== null && spec !== null && (
        <form
          aria-label={m.actions[action]}
          onSubmit={(e) => {
            e.preventDefault();
            void controller.submit();
          }}
        >
          {action === "TRIAGE" && (
            <dl className="issue-triage-confirm">
              <dt>{m.assignee}</dt>
              <dd>{issue.assigneeId == null ? m.noAssignee : directory.nameOf(issue.assigneeId)}</dd>
              <dt>{m.severity}</dt>
              <dd>{issue.severity === undefined ? "" : severityLabel(issue.severity)}</dd>
            </dl>
          )}
          {action === "REASSIGN" && (
            <>
              {members === null ? (
                <label className="field">
                  {m.newAssigneeId}
                  <input type="text" value={s.newAssigneeId} disabled={s.submitting} onChange={(e) => controller.edit({ newAssigneeId: e.target.value })} />
                </label>
              ) : (
                <label className="field">
                  {m.newAssigneePicker}
                  <select value={s.newAssigneeId} disabled={s.submitting} onChange={(e) => controller.edit({ newAssigneeId: e.target.value })}>
                    <option value="">—</option>
                    {members.map((x) => (
                      <option key={x.userId} value={x.userId}>{directory.nameOf(x.userId)}</option>
                    ))}
                  </select>
                </label>
              )}
              {fields.has("assignee") && (
                <Notice tone="red">{clientCode("assignee") === "required" ? m.assigneeRequired : clientCode("assignee") === "unchanged" ? m.assigneeUnchanged : `${m.newAssigneeId}: ${m.fieldInvalid}`}</Notice>
              )}
            </>
          )}
          <label className="field">
            {noteLabel}
            <textarea value={s.note} disabled={s.submitting} onChange={(e) => controller.edit({ note: e.target.value })} />
          </label>
          {fields.has("note") && <Notice tone="red">{clientCode("note") === "required" ? (noteLabel === m.reason ? m.reasonRequired : m.noteRequired) : `${noteLabel}: ${m.fieldInvalid}`}</Notice>}
          {spec.evidenceMin > 0 && (
            <div className="field wide" aria-label={m.evidenceLabel}>
              {hasEvidence && (
                <button type="button" className="button small" disabled={s.uploading || s.submitting} onClick={() => void controller.attach()}>
                  {s.uploading ? m.attaching : m.attach}
                </button>
              )}
              {s.attachments.length > 0 && (
                <ul aria-label={m.attachmentsLabel}>
                  {s.attachments.map((a, i) => (
                    <li key={a.revisionId}>
                      {a.fileName} ({formatSize(a.sizeBytes)})
                      <button type="button" className="button small ghost" disabled={s.submitting} onClick={() => controller.removeAttachment(i)}>
                        {m.removeAttachment}
                      </button>
                      {s.fieldErrors[`/evidenceRevisionIds/${i}`] !== undefined && <Notice tone="red">{m.attachmentError}</Notice>}
                    </li>
                  ))}
                </ul>
              )}
              {s.attachMessage !== null && <Notice tone="red">{m.attachMessages[s.attachMessage]}</Notice>}
              {fields.has("evidence") && Object.keys(s.fieldErrors).every((p) => !/^\/evidenceRevisionIds\/\d+$/.test(p)) && (
                <Notice tone="red">{clientCode("evidence") === "required" ? m.evidenceRequired : m.evidenceInvalid}</Notice>
              )}
            </div>
          )}
          {blocked && <Notice tone="amber">{m.offline}</Notice>}
          <div className="button-row">
            <button type="submit" className="button primary" disabled={disabled || s.uploading}>
              {s.submitting ? m.submitting : action === "TRIAGE" ? m.triageConfirm : m.submit}
            </button>
            <button type="button" className="button ghost" disabled={s.submitting} onClick={() => controller.cancel()}>{m.cancel}</button>
          </div>
        </form>
      )}
      {s.failure !== null && (
        <Notice tone="red">
          {s.failure.messageKey === "requestFailed" ? m.requestFailed : m.errors[s.failure.messageKey]}
          {s.failure.code !== null && ` (${s.failure.code})`}
        </Notice>
      )}
      {s.failure?.conflict === true && (
        <button type="button" className="button small" onClick={() => void controller.reload()}>{m.reload}</button>
      )}
    </section>
  );
}

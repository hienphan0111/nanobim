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
import type { IssueEvidenceApi } from "./issue-evidence-attach.js";
import { EMPTY_DIRECTORY, type MemberDirectory } from "./member-directory.js";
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
  directory,
  evidenceApi,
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
  /** General form only: assignee picker by name. Without a loaded directory the UUID field stays. */
  directory?: MemberDirectory;
  /** General form only: enables "Đính kèm ảnh". */
  evidenceApi?: IssueEvidenceApi;
}) {
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const fixed = fixedSource !== undefined;
  const initialRef = useRef(initialValues);
  const directoryRef = useRef(directory ?? EMPTY_DIRECTORY);
  directoryRef.current = directory ?? EMPTY_DIRECTORY;
  const evidenceRef = useRef(evidenceApi);
  evidenceRef.current = evidenceApi;
  const [controller, setController] = useState<IssueCreateController | null>(null);
  useEffect(() => {
    const c = new IssueCreateController(api, projectId, userId, onCreated, undefined, canSubmit,
      fixed ? (values) => onSubmitRef.current?.(values) : undefined, initialRef.current,
      fixed ? {} : {
        ...(evidenceRef.current === undefined ? {} : { evidenceApi: evidenceRef.current }),
        assignableIds: () => {
          const d = directoryRef.current;
          return d.getState().loaded ? d.assignableMembers().map((x) => x.userId) : null;
        },
      },
    );
    setController(c);
    return () => c.dispose();
    // onCreated is captured once per form instance (the list page remounts it per open).
  }, [api, projectId, userId, canSubmit, fixed]);
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <FormContent controller={controller} onCancel={onCancel} blocked={blocked} fixed={fixed} busy={busy} directory={directory ?? EMPTY_DIRECTORY} hasEvidence={evidenceApi !== undefined} />;
}

function FormContent({ controller, onCancel, blocked, fixed, busy, directory, hasEvidence }: {
  directory: MemberDirectory;
  hasEvidence: boolean;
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
  const { values, fieldErrors, submitting, error, attachments, uploading, attachMessage } = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  const dir = useSyncExternalStore(directory.subscribe, directory.getState, directory.getState);
  const assignable = !fixed && dir.loaded ? directory.assignableMembers() : null;
  const err = (path: string) =>
    fieldErrors[path] === undefined ? null : (
      <Notice tone="red">{fieldErrors[path] === "notAssignable" ? m.notAssignable : m.fieldErrors[path] ?? m.invalidField}</Notice>
    );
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
      {assignable === null ? (
        <label className="field">
          {m.fieldAssignee}
          <input value={values.assigneeId} onChange={(e) => controller.setField("assigneeId", e.target.value)} />
        </label>
      ) : (
        <label className="field">
          {m.fieldAssigneePicker}
          <select value={values.assigneeId} onChange={(e) => controller.setField("assigneeId", e.target.value)}>
            {!assignable.some((x) => x.userId === values.assigneeId) && <option value={values.assigneeId}>{m.assigneeNone}</option>}
            {assignable.map((x) => (
              <option key={x.userId} value={x.userId}>{directory.nameOf(x.userId)}</option>
            ))}
          </select>
        </label>
      )}
      {err("/assigneeId")}
      <label className="field">
        {m.fieldDueDate}
        <input type="date" value={values.dueDate} onChange={(e) => controller.setField("dueDate", e.target.value)} />
      </label>
      {err("/dueDate")}
      {hasEvidence && !fixed && (
        <div className="field wide">
          <button type="button" className="button small" disabled={uploading || submitting} onClick={() => void controller.attach()}>
            {uploading ? m.attaching : m.attach}
          </button>
          {attachments.length > 0 && (
            <ul aria-label={m.attachmentsLabel}>
              {attachments.map((a, i) => (
                <li key={a.revisionId}>
                  {a.fileName} ({formatSize(a.sizeBytes)})
                  <button type="button" className="button small ghost" disabled={submitting} onClick={() => controller.removeAttachment(i)}>
                    {m.removeAttachment}
                  </button>
                  {fieldErrors[`/attachmentRevisionIds/${i}`] !== undefined && <Notice tone="red">{m.attachmentError}</Notice>}
                </li>
              ))}
            </ul>
          )}
          {attachMessage !== null && <Notice tone="red">{m.attachMessages[attachMessage]}</Notice>}
        </div>
      )}
      {error !== null && <Notice tone="red">{m.requestFailed} ({error})</Notice>}
      {blocked && <Notice tone="amber">{m.offline}</Notice>}
      </div>
      <div className="button-row">
        <button type="submit" className="button primary" disabled={submitting || uploading || blocked || busy}>{submitting ? m.submitting : m.submit}</button>
        {!fixed && <button type="button" className="button ghost" onClick={onCancel}>{m.cancel}</button>}
      </div>
    </form>
  );
}

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

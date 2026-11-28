import { useEffect, useState, useSyncExternalStore } from "react";
import { Notice } from "../ui/components.js";
import { desktopMessages } from "../messages.js";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import { documentDetailMessages } from "./document-detail-messages.js";
import { uploadErrorMessage } from "./project-documents-messages.js";
import { isUploadActive } from "./source-upload-controller.js";
import {
  DocumentRevisionController,
  type DocumentRevisionApi,
  type DocumentRevisionState,
  type RevisionDetail,
} from "./document-revision-controller.js";

const m = documentDetailMessages.revision;

export function DocumentRevisionAction({ api, detail, projectId, hasEtag, onRevised, offlineDecision }: {
  api: DocumentRevisionApi;
  detail: RevisionDetail;
  projectId: string;
  /** False disables the action: without the server ETag there is no If-Match to send. */
  hasEtag: boolean;
  onRevised: () => void;
  offlineDecision?: OfflineDecision;
}) {
  const [open, setOpen] = useState(false);
  // A mutation needing the network: blocked offline, never queued.
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const [controller, setController] = useState<DocumentRevisionController | null>(null);
  useEffect(() => {
    const next = new DocumentRevisionController(api, detail, projectId, onRevised, { canSubmit });
    setController(next);
    return () => next.dispose();
    // onRevised is captured once per controller.
  }, [api, detail, projectId, canSubmit]);
  if (!open) {
    return <button type="button" className="button" disabled={!hasEtag || blocked} onClick={() => setOpen(true)}>{m.open}</button>;
  }
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <RevisionForm controller={controller} hasEtag={hasEtag} blocked={blocked} onClose={() => setOpen(false)} />;
}

function stepLabel(state: DocumentRevisionState): string {
  if (state.creating) return m.steps["creating"]!;
  if (state.created) return m.created;
  const { step } = state.upload;
  return Object.hasOwn(m.steps, step) ? m.steps[step]! : "";
}

function errorText(code: string, backendCode?: string): string {
  return code === "SOURCE_REJECTED" ? m.rejected : uploadErrorMessage(code, backendCode);
}

export function RevisionForm({ controller, hasEtag, blocked, onClose }: {
  controller: DocumentRevisionController;
  hasEtag: boolean;
  blocked: boolean;
  onClose: () => void;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { values, fieldErrors, error, upload } = state;
  const active = isUploadActive(upload.step);
  const busy = active || state.creating;
  const fieldError = (path: string) =>
    fieldErrors[path] === undefined ? null : <p className="field-error" role="alert">{m.fieldErrors[fieldErrors[path]!] ?? m.invalidField}</p>;
  return (
    <form
      aria-label={m.title}
      onSubmit={(e) => {
        e.preventDefault();
        controller.submit();
      }}
    >
      <h4>{m.title}</h4>
      <label className="field">
        {m.fieldLabel}
        <input value={values.revisionLabel} disabled={busy} onChange={(e) => controller.setField("revisionLabel", e.target.value)} />
      </label>
      {fieldError("/revisionLabel")}
      <label className="field">
        {m.fieldDate}
        <input type="date" value={values.effectiveDate} disabled={busy} onChange={(e) => controller.setField("effectiveDate", e.target.value)} />
      </label>
      {fieldError("/effectiveDate")}
      <p role="status" aria-live="polite">{stepLabel(state)}</p>
      {state.stale && <Notice tone="amber">{m.stale}</Notice>}
      {!hasEtag && <Notice tone="amber">{m.noEtag}</Notice>}
      {blocked && <Notice tone="amber">{m.offline}</Notice>}
      {error !== null && <Notice tone="red">{errorText(error.code, error.backendCode)}</Notice>}
      <button type="submit" className="button primary" disabled={busy || blocked || !hasEtag}>{m.submit}</button>
      {error?.code === "UPLOAD_TRANSPORT_FAILED" && (
        <button type="button" className="button" disabled={busy || blocked || !hasEtag} onClick={() => controller.retryUpload()}>{m.retry}</button>
      )}
      {active && <button type="button" className="button danger" onClick={() => controller.cancel()}>{m.cancel}</button>}
      <button type="button" className="button ghost" disabled={busy} onClick={onClose}>{m.close}</button>
    </form>
  );
}

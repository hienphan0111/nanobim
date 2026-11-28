import { useEffect, useState, useSyncExternalStore } from "react";
import { Notice, Panel } from "../ui/components.js";
import { desktopMessages } from "../messages.js";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import { ProjectEventsController } from "../project-events.js";
import type { PageProps } from "./registry.js";
import {
  DOCUMENT_KINDS,
  DocumentUploadController,
  type DocumentKind,
  type DocumentUploadApi,
  type DocumentUploadState,
} from "./document-upload-controller.js";
import { isUploadActive, MAX_REASON_LENGTH } from "./source-upload-controller.js";
import { projectDocumentsMessages as pm, uploadErrorMessage } from "./project-documents-messages.js";

const m = pm.upload;

export function UploadDocumentAction({ api, events, projectId, userId, onCreated, offlineDecision }: {
  api: DocumentUploadApi;
  events: PageProps["events"];
  projectId: string;
  userId: string | null;
  onCreated: () => void;
  offlineDecision?: OfflineDecision;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="documents-upload">
      {!open && (
        <button type="button" className="button primary" onClick={() => setOpen(true)}>{m.open}</button>
      )}
      {open && (
        <UploadDocumentForm
          api={api}
          events={events}
          projectId={projectId}
          userId={userId}
          onCreated={onCreated}
          onClose={() => setOpen(false)}
          offlineDecision={offlineDecision}
        />
      )}
    </div>
  );
}

function UploadDocumentForm({ api, events, projectId, userId, onCreated, onClose, offlineDecision }: {
  api: DocumentUploadApi;
  events: PageProps["events"];
  projectId: string;
  userId: string | null;
  onCreated: () => void;
  onClose: () => void;
  offlineDecision?: OfflineDecision;
}) {
  // A mutation needing the network: blocked offline, never queued.
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const [controller, setController] = useState<DocumentUploadController | null>(null);
  useEffect(() => {
    const next = new DocumentUploadController(api, projectId, userId, onCreated, { canSubmit });
    const live = new ProjectEventsController(events, projectId, ["source.ready"], (event) => {
      const { payload } = event;
      if (typeof payload !== "object" || payload === null || !("sourceRevisionId" in payload)) return;
      if (typeof payload.sourceRevisionId === "string") next.notifySourceReady(payload.sourceRevisionId);
    });
    setController(next);
    return () => {
      live.dispose();
      next.dispose();
    };
    // onCreated is captured once per form instance.
  }, [api, events, projectId, userId, canSubmit]);
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <FormContent controller={controller} blocked={blocked} onClose={onClose} />;
}

function stepLabel(state: DocumentUploadState): string {
  if (state.creating) return m.steps["creating"]!;
  const base = baseStepLabel(state);
  const extra = cancelOutcomeLabel(state.upload);
  return extra === undefined ? base : `${base} ${extra}`;
}

function baseStepLabel(state: DocumentUploadState): string {
  const { step } = state.upload;
  if (step === "ready") return state.created ? m.created : m.steps["ready"]!;
  return Object.hasOwn(m.steps, step) ? m.steps[step]! : "";
}

/** The too-late notice after `ready`, or a cancel error while still `scanning`; server text is never used. */
function cancelOutcomeLabel({ step, notice, error }: DocumentUploadState["upload"]): string | undefined {
  if (step === "ready" && notice !== undefined && Object.hasOwn(m.cancelNotices, notice)) return m.cancelNotices[notice];
  if (step === "scanning" && error !== undefined && Object.hasOwn(m.cancelErrors, error.code)) return m.cancelErrors[error.code];
  return undefined;
}

function FormContent({ controller, blocked, onClose }: { controller: DocumentUploadController; blocked: boolean; onClose: () => void }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { values, fieldErrors, error, upload } = state;
  const active = isUploadActive(upload.step);
  const busy = active || state.creating;
  const scanning = upload.step === "scanning";
  const [reason, setReason] = useState<string>(m.defaultCancelReason);
  const [reasonInvalid, setReasonInvalid] = useState(false);
  const fieldError = (path: string) =>
    fieldErrors[path] === undefined ? null : <p className="field-error" role="alert">{m.fieldErrors[fieldErrors[path]!] ?? m.invalidField}</p>;
  return (
    <Panel title={m.title}>
    <form
      aria-label={m.title}
      onSubmit={(e) => {
        e.preventDefault();
        controller.submit();
      }}
    >
      <label className="field">
        {m.fieldCode}
        <input value={values.code} disabled={busy} onChange={(e) => controller.setField("code", e.target.value)} />
      </label>
      {fieldError("/code")}
      <label className="field">
        {m.fieldName}
        <input value={values.name} disabled={busy} onChange={(e) => controller.setField("name", e.target.value)} />
      </label>
      {fieldError("/name")}
      <label className="field">
        {m.fieldKind}
        <select value={values.kind} disabled={busy} onChange={(e) => controller.setField("kind", e.target.value as DocumentKind)}>
          {DOCUMENT_KINDS.map((k) => (
            <option key={k} value={k}>{m.kinds[k]}</option>
          ))}
        </select>
      </label>
      {fieldError("/kind")}
      <p className="note-line" role="status" aria-live="polite">{stepLabel(state)}</p>
      {blocked && <Notice tone="amber">{m.offline}</Notice>}
      {error !== null && <Notice tone="red">{uploadErrorMessage(error.code, error.backendCode)}</Notice>}
      <button type="submit" className="button primary" disabled={busy || blocked}>{m.submit}</button>
      {error?.code === "UPLOAD_TRANSPORT_FAILED" && (
        <button type="button" className="button" disabled={busy || blocked} onClick={() => controller.retryUpload()}>{m.retry}</button>
      )}
      {scanning && (
        <>
          <label className="field">
            {m.cancelReason}
            <input
              value={reason}
              maxLength={MAX_REASON_LENGTH}
              onChange={(e) => {
                setReason(e.target.value);
                setReasonInvalid(false);
              }}
            />
          </label>
          {reasonInvalid && <Notice tone="red">{m.cancelReasonInvalid}</Notice>}
          <button
            type="button"
            className="button danger"
            disabled={blocked || upload.canCancelRemote !== true || reason.trim() === ""}
            onClick={() => {
              void controller.upload.cancelProcessing(reason).then((r) => setReasonInvalid(!r.ok));
            }}
          >
            {m.cancelProcessing}
          </button>
        </>
      )}
      {active && !scanning && <button type="button" className="button danger" onClick={() => controller.cancel()}>{m.cancel}</button>}
      <button type="button" className="button ghost" disabled={busy} onClick={onClose}>{m.close}</button>
    </form>
    </Panel>
  );
}

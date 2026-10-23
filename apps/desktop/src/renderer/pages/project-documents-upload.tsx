import { useEffect, useState, useSyncExternalStore } from "react";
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
import { isUploadActive } from "./source-upload-controller.js";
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
    <div>
      {!open && (
        <button type="button" onClick={() => setOpen(true)}>{m.open}</button>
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
  const { step } = state.upload;
  if (step === "ready") return state.created ? m.created : m.steps["ready"]!;
  return Object.hasOwn(m.steps, step) ? m.steps[step]! : "";
}

function FormContent({ controller, blocked, onClose }: { controller: DocumentUploadController; blocked: boolean; onClose: () => void }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { values, fieldErrors, error, upload } = state;
  const active = isUploadActive(upload.step);
  const busy = active || state.creating;
  const fieldError = (path: string) =>
    fieldErrors[path] === undefined ? null : <p role="alert">{m.fieldErrors[fieldErrors[path]!] ?? m.invalidField}</p>;
  return (
    <form
      aria-label={m.title}
      onSubmit={(e) => {
        e.preventDefault();
        controller.submit();
      }}
    >
      <h3>{m.title}</h3>
      <label>
        {m.fieldCode}
        <input value={values.code} disabled={busy} onChange={(e) => controller.setField("code", e.target.value)} />
      </label>
      {fieldError("/code")}
      <label>
        {m.fieldName}
        <input value={values.name} disabled={busy} onChange={(e) => controller.setField("name", e.target.value)} />
      </label>
      {fieldError("/name")}
      <label>
        {m.fieldKind}
        <select value={values.kind} disabled={busy} onChange={(e) => controller.setField("kind", e.target.value as DocumentKind)}>
          {DOCUMENT_KINDS.map((k) => (
            <option key={k} value={k}>{m.kinds[k]}</option>
          ))}
        </select>
      </label>
      {fieldError("/kind")}
      <p role="status" aria-live="polite">{stepLabel(state)}</p>
      {blocked && <p role="status">{m.offline}</p>}
      {error !== null && <p role="alert">{uploadErrorMessage(error.code, error.backendCode)}</p>}
      <button type="submit" disabled={busy || blocked}>{m.submit}</button>
      {error?.code === "UPLOAD_TRANSPORT_FAILED" && (
        <button type="button" disabled={busy || blocked} onClick={() => controller.retryUpload()}>{m.retry}</button>
      )}
      {active && <button type="button" onClick={() => controller.cancel()}>{m.cancel}</button>}
      <button type="button" disabled={busy} onClick={onClose}>{m.close}</button>
    </form>
  );
}

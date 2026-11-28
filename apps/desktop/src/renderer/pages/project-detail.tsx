import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { useActionGate } from "../network-status.js";
import {
  ProjectDetailController,
  type DetailField,
  type ProjectDetailApi,
  type ProjectDetailState,
  type ProjectDto,
} from "./project-detail-controller.js";
import { Badge } from "../ui/components.js";
import "./project-catalog.css";
import { projectDetailMessages as m } from "./project-detail-messages.js";
import { PROJECT_MODES } from "./project-create-controller.js";
import type { PageProps } from "./registry.js";

export interface ProjectDetailPanelProps {
  api: ProjectDetailApi;
  projectId: string;
  offlineDecision?: PageProps["offlineDecision"];
  onClose: () => void;
  onProjectUpdated?: (project: ProjectDto) => void;
  onProjectArchived?: (project: ProjectDto) => void;
  onNotFound?: () => void;
}

type Callbacks = Pick<ProjectDetailPanelProps, "onProjectUpdated" | "onProjectArchived" | "onNotFound">;

/** Details of one project. Mount it with `key={projectId}`: each panel owns one controller. */
export function ProjectDetailPanel(props: ProjectDetailPanelProps) {
  const { api, projectId, offlineDecision } = props;
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const callbacks = useRef<Callbacks>(props);
  callbacks.current = props;
  const [session, setSession] = useState<{ controller: ProjectDetailController; projectId: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    const controller = new ProjectDetailController(api, projectId, {
      canSubmit,
      onProjectUpdated: (p) => {
        setSaved(m.saved);
        callbacks.current.onProjectUpdated?.(p);
      },
      onProjectArchived: (p) => {
        setSaved(m.archivedDone);
        callbacks.current.onProjectArchived?.(p);
      },
      onNotFound: () => callbacks.current.onNotFound?.(),
    });
    setSession({ controller, projectId });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId, canSubmit]);
  useEffect(() => {
    session?.controller.refreshAvailability();
  }, [session, blocked]);
  if (session === null || session.projectId !== projectId) return <p>{desktopMessages.loading}</p>;
  return (
    <PanelContent controller={session.controller} blocked={blocked} saved={saved} clearSaved={() => setSaved(null)} onClose={props.onClose} />
  );
}

function PanelContent({ controller, blocked, saved, clearSaved, onClose }: {
  controller: ProjectDetailController;
  blocked: boolean;
  saved: string | null;
  clearSaved: () => void;
  onClose: () => void;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [pendingAction, setPendingAction] = useState<"save" | "archive" | null>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const { archived, draft, project } = state;
  useEffect(() => {
    if (archived) setConfirming(false);
  }, [archived]);
  const ready = state.status === "ready";
  const locked = !ready || archived || state.saving;
  let status = state.message ?? "";
  if (!status && state.saving) status = pendingAction === "archive" ? m.archiving : m.saving;
  if (!status && blocked) status = m.offline;
  if (!status && saved !== null) status = saved;
  const errId = (f: string) => `${id}-err-${f}`;
  const field = (f: DetailField, label: string, type: "text" | "date" = "text") => (
    <div>
      <label className="field">
        {label}
        <input
          type={type}
          disabled={locked}
          value={draft[f]}
          aria-invalid={state.fieldErrors[f] !== undefined}
          aria-describedby={state.fieldErrors[f] !== undefined ? errId(f) : undefined}
          onChange={(e) => {
            clearSaved();
            controller.setField(f, e.target.value);
          }}
        />
      </label>
      {state.fieldErrors[f] !== undefined && <small id={errId(f)} className="project-field-error">{state.fieldErrors[f]}</small>}
    </div>
  );
  return (
    <section className="panel" aria-labelledby={`${id}-title`}>
      <div className="panel-header">
        <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
          {project === null ? m.title : `${project.code} ${project.name}`}
        </h2>
        <div className="button-row">
          {archived && <Badge tone="gray">{m.archivedBadge}</Badge>}
          <button type="button" className="button small" onClick={onClose}>{m.close}</button>
        </div>
      </div>
      <div className="panel-content stack">
      <div role="status" aria-live="polite" className="project-note muted">{status}</div>
      {state.status === "loading" && project === null && <p>{m.loading}</p>}
      {project !== null && (
        <>
          <form
            aria-label={m.title}
            onSubmit={(e) => {
              e.preventDefault();
              clearSaved();
              setPendingAction("save");
              void controller.save();
            }}
          >
            <div className="form-grid">
            {field("code", m.fieldCode)}
            {field("name", m.fieldName)}
            {field("phase", m.fieldPhase)}
            <div>
            <label className="field">
              {m.fieldMode}
              <select
                disabled={locked}
                value={draft.mode}
                aria-invalid={state.fieldErrors.mode !== undefined}
                aria-describedby={state.fieldErrors.mode !== undefined ? errId("mode") : undefined}
                onChange={(e) => {
                  clearSaved();
                  controller.setField("mode", e.target.value);
                }}
              >
                {PROJECT_MODES.map((x) => (
                  <option key={x} value={x}>{m.modes[x]}</option>
                ))}
              </select>
            </label>
            {state.fieldErrors.mode !== undefined && <small id={errId("mode")} className="project-field-error">{state.fieldErrors.mode}</small>}
            </div>
            {field("timezone", m.fieldTimezone)}
            {field("startDate", m.fieldStartDate, "date")}
            {field("endDate", m.fieldEndDate, "date")}
            </div>
            <div className="project-form-actions">
              <button type="submit" className="button primary" disabled={!state.canSave}>{state.saving && pendingAction === "save" ? m.saving : m.save}</button>
            </div>
          </form>
          {!confirming && (
            <button type="button" className="button danger" disabled={locked} onClick={() => setConfirming(true)}>{m.archiveTitle}</button>
          )}
          {confirming && !archived && (
            <form
              aria-label={m.archiveTitle}
              onSubmit={(e) => {
                e.preventDefault();
                clearSaved();
                setPendingAction("archive");
                void controller.archive();
              }}
            >
              <label className="field">
                {m.fieldReason}
                <textarea
                  required
                  disabled={state.saving}
                  value={state.reason}
                  aria-invalid={state.fieldErrors.reason !== undefined}
                  aria-describedby={state.fieldErrors.reason !== undefined ? errId("reason") : undefined}
                  onChange={(e) => {
                    clearSaved();
                    controller.setReason(e.target.value);
                  }}
                />
              </label>
              {state.fieldErrors.reason !== undefined && <small id={errId("reason")} className="project-field-error">{state.fieldErrors.reason}</small>}
              <button type="submit" className="button danger" disabled={!state.canArchive}>{m.confirmArchive}</button>
            </form>
          )}
        </>
      )}
      </div>
    </section>
  );
}

export type { ProjectDetailState };

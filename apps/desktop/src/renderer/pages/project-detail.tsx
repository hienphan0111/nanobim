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
import { ProjectClone } from "./project-clone.js";
import { projectDetailMessages as m } from "./project-detail-messages.js";
import type { ProjectMembersApi } from "./project-members-controller.js";
import { ProjectMembersSection } from "./project-members.js";
import { PROJECT_MODES } from "./project-create-controller.js";
import type { PageProps } from "./registry.js";

export interface ProjectDetailPanelProps {
  api: ProjectDetailApi & ProjectMembersApi;
  projectId: string;
  offlineDecision?: PageProps["offlineDecision"];
  selfUserId?: string | null;
  onClose: () => void;
  onProjectUpdated?: (project: ProjectDto) => void;
  onProjectArchived?: (project: ProjectDto) => void;
  onProjectCloned?: (project: ProjectDto) => void;
  onNotFound?: () => void;
}

type Callbacks = Pick<ProjectDetailPanelProps, "onProjectUpdated" | "onProjectArchived" | "onProjectCloned" | "onNotFound">;

/** Details of one project. Mount it with `key={projectId}`: each panel owns one controller. */
export function ProjectDetailPanel(props: ProjectDetailPanelProps) {
  const { api, projectId, offlineDecision } = props;
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const callbacks = useRef<Callbacks>(props);
  callbacks.current = props;
  const [session, setSession] = useState<{ controller: ProjectDetailController; projectId: string } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  // Clone and metadata writes are serialized: a source reload must never discard a pending save reply.
  const [cloneBusy, setCloneBusy] = useState(false);
  const cloneBusyRef = useRef(false);
  cloneBusyRef.current = cloneBusy;
  useEffect(() => {
    const controller = new ProjectDetailController(api, projectId, {
      canSubmit: () => canSubmit() && !cloneBusyRef.current,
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
  }, [session, blocked, cloneBusy]);
  if (session === null || session.projectId !== projectId) return <p>{desktopMessages.loading}</p>;
  return (
    <PanelContent api={api} projectId={projectId} selfUserId={props.selfUserId ?? null} canSubmit={canSubmit} controller={session.controller} onCloned={(p) => callbacks.current.onProjectCloned?.(p)} onCloneBusy={setCloneBusy} onNotFound={() => callbacks.current.onNotFound?.()} blocked={blocked} saved={saved} clearSaved={() => setSaved(null)} onClose={props.onClose} />
  );
}

function PanelContent({ api, projectId, selfUserId, canSubmit, controller, onCloned, onCloneBusy, onNotFound, blocked, saved, clearSaved, onClose }: {
  api: ProjectDetailApi & ProjectMembersApi;
  projectId: string;
  selfUserId: string | null;
  canSubmit: () => boolean;
  onCloned: (project: ProjectDto) => void;
  onCloneBusy: (busy: boolean) => void;
  onNotFound: () => void;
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
  // Once loaded, the clone form stays mounted through a failed reload so its draft survives.
  const everLoaded = useRef(false);
  if (project !== null) everLoaded.current = true;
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
    <>
      <label>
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
      {state.fieldErrors[f] !== undefined && <p id={errId(f)}>{state.fieldErrors[f]}</p>}
    </>
  );
  return (
    <section aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} ref={heading} tabIndex={-1}>
        {project === null ? m.title : `${project.code} ${project.name}`}
      </h3>
      {archived && <p>{m.archivedBadge}</p>}
      <div role="status" aria-live="polite">{status}</div>
      {state.status === "loading" && project === null && <p>{m.loading}</p>}
      {project === null && state.status === "error" && (
        <button type="button" onClick={() => void controller.load()}>{m.reload}</button>
      )}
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
            {field("code", m.fieldCode)}
            {field("name", m.fieldName)}
            {field("phase", m.fieldPhase)}
            <label>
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
            {state.fieldErrors.mode !== undefined && <p id={errId("mode")}>{state.fieldErrors.mode}</p>}
            {field("timezone", m.fieldTimezone)}
            {field("startDate", m.fieldStartDate, "date")}
            {field("endDate", m.fieldEndDate, "date")}
            <button type="submit" disabled={!state.canSave}>{state.saving && pendingAction === "save" ? m.saving : m.save}</button>
          </form>
          {!confirming && (
            <button type="button" disabled={locked} onClick={() => setConfirming(true)}>{m.archiveTitle}</button>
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
              <label>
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
              {state.fieldErrors.reason !== undefined && <p id={errId("reason")}>{state.fieldErrors.reason}</p>}
              <button type="submit" disabled={!state.canArchive}>{m.confirmArchive}</button>
            </form>
          )}
          <ProjectMembersSection
            api={api}
            projectId={projectId}
            selfUserId={selfUserId}
            canSubmit={canSubmit}
            disabled={archived || blocked}
            onProjectArchived={() => void controller.load()}
          />
        </>
      )}
      {everLoaded.current && (
        <ProjectClone
          api={api}
          projectId={projectId}
          getEtag={() => controller.getState().etag}
          // The loaded ETag is only trusted while no reload or save is in flight.
          canSubmit={() => {
            const s = controller.getState();
            return canSubmit() && s.status === "ready" && !s.saving;
          }}
          sourceReady={ready && !state.saving}
          onBusyChange={onCloneBusy}
          blocked={blocked}
          onStale={() => void controller.load()}
          onCloned={onCloned}
          onNotFound={onNotFound}
        />
      )}
      <button type="button" onClick={onClose}>{m.close}</button>
    </section>
  );
}

export type { ProjectDetailState };

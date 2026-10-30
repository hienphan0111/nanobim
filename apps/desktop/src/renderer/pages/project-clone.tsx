import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { ProjectCloneController, type ProjectCloneApi } from "./project-clone-controller.js";
import type { ProjectDto } from "./project-detail-controller.js";
import { projectDetailMessages as m } from "./project-detail-messages.js";

export interface ProjectCloneProps {
  api: ProjectCloneApi;
  projectId: string;
  /** ETag of the source as loaded by the panel; read when the form is submitted. */
  getEtag: () => string | null;
  canSubmit: () => boolean;
  blocked: boolean;
  /** False while the source is reloading or being saved; re-evaluates `canSubmit`. */
  sourceReady: boolean;
  onBusyChange: (busy: boolean) => void;
  onStale: () => void;
  onCloned: (project: ProjectDto) => void;
  onNotFound: () => void;
}

/** Clone form of the source project; also available when the source is archived. */
export function ProjectClone(props: ProjectCloneProps) {
  const { api, projectId, blocked, sourceReady } = props;
  const latest = useRef(props);
  latest.current = props;
  const [session, setSession] = useState<{ controller: ProjectCloneController; projectId: string } | null>(null);
  useEffect(() => {
    const controller = new ProjectCloneController(api, projectId, {
      getEtag: () => latest.current.getEtag(),
      canSubmit: () => latest.current.canSubmit(),
      onSubmittingChange: (b) => latest.current.onBusyChange(b),
      onStale: () => latest.current.onStale(),
      onCloned: (p) => latest.current.onCloned(p),
      onNotFound: () => latest.current.onNotFound(),
    });
    setSession({ controller, projectId });
    return () => controller.dispose();
  }, [api, projectId]);
  useEffect(() => {
    session?.controller.refreshAvailability();
  }, [session, blocked, sourceReady]);
  if (session === null || session.projectId !== projectId) return null;
  return <CloneForm controller={session.controller} blocked={blocked} />;
}

function CloneForm({ controller, blocked }: { controller: ProjectCloneController; blocked: boolean }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const id = useId();
  const { draft, fieldErrors } = state;
  let status = state.message ?? "";
  if (!status && state.submitting) status = m.cloning;
  if (!status && blocked) status = m.offline;
  const errId = (f: string) => `${id}-err-${f}`;
  const text = (f: "newCode" | "newName", label: string) => (
    <>
      <label>
        {label}
        <input
          type="text"
          disabled={state.submitting}
          value={draft[f]}
          aria-invalid={fieldErrors[f] !== undefined}
          aria-describedby={fieldErrors[f] !== undefined ? errId(f) : undefined}
          onChange={(e) => controller.setField(f, e.target.value)}
        />
      </label>
      {fieldErrors[f] !== undefined && <p id={errId(f)}>{fieldErrors[f]}</p>}
    </>
  );
  const check = (f: "copyConfig" | "copyTemplates", label: string) => (
    <label>
      <input
        type="checkbox"
        disabled={state.submitting}
        checked={draft[f]}
        onChange={(e) => controller.setField(f, e.target.checked)}
      />
      {label}
    </label>
  );
  return (
    <form
      aria-label={m.cloneTitle}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <h4>{m.cloneTitle}</h4>
      <div role="status" aria-live="polite">{status}</div>
      {text("newCode", m.fieldNewCode)}
      {text("newName", m.fieldNewName)}
      {check("copyConfig", m.copyConfig)}
      {check("copyTemplates", m.copyTemplates)}
      <button type="submit" disabled={!state.canSubmit}>{state.submitting ? m.cloning : m.clone}</button>
    </form>
  );
}

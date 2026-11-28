import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { BasisProposeController, type BasisListSink, type BasisProposeApi } from "./basis-propose-controller.js";
import { Notice } from "../ui/components.js";
import "./project-settings.css";
import { projectSettingsMessages as m } from "./project-settings-messages.js";

/** One controller per project; disposed on project change and unmount. */
export function BasisProposeForm({ api, projectId, basis, blocked, canSubmit }: {
  api: BasisProposeApi;
  projectId: string;
  basis: BasisListSink;
  blocked: boolean;
  canSubmit: () => boolean;
}) {
  const [session, setSession] = useState<{ api: BasisProposeApi; projectId: string; controller: BasisProposeController } | null>(null);
  useEffect(() => {
    const controller = new BasisProposeController(api, projectId, basis, { canSubmit });
    setSession({ api, projectId, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId, basis, canSubmit]);
  useEffect(() => {
    session?.controller.refreshAvailability();
  }, [session, blocked]);
  if (session === null || session.api !== api || session.projectId !== projectId) return <p>{desktopMessages.loading}</p>;
  return <ProposeContent controller={session.controller} blocked={blocked} />;
}

function ProposeContent({ controller, blocked }: { controller: BasisProposeController; blocked: boolean }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const id = useId();
  const dateErrorId = `${id}-date-error`;
  const assumptionsErrorId = `${id}-assumptions-error`;
  const dateError = state.fieldErrors["/effectiveDate"];
  const assumptionsError = state.fieldErrors["/assumptions"];
  const { sources } = state;
  const selectedIds = new Set(state.selected.map((s) => s.sourceRevisionId));
  const inactiveIds = new Set(state.selected.filter((s) => s.inactive).map((s) => s.sourceRevisionId));
  // Selected sources that a reload no longer lists stay visible so they can be unchecked.
  const listed = new Set(sources.items.map((s) => s.sourceRevisionId));
  const rows = [...state.selected.filter((s) => !listed.has(s.sourceRevisionId)), ...sources.items];
  let status = state.message ?? "";
  if (!status && state.saving) status = m.basisProposing;
  if (!status && blocked) status = m.basisOffline;
  return (
    <form
      aria-label={m.basisProposeTitle}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <h3>{m.basisProposeTitle}</h3>
      <div role="status" aria-live="polite">{status !== "" && <Notice tone="amber">{status}</Notice>}</div>
      <fieldset className="settings-fieldset" disabled={state.saving}>
        <legend>{m.basisSources}</legend>
        {sources.error !== null && (
          <>
            <Notice tone="red">{m.basisSourcesLoadFailed}</Notice>
            <button type="button" className="button small" disabled={sources.loading} onClick={() => void controller.load()}>{m.basisReload}</button>
          </>
        )}
        {!sources.loading && rows.length === 0 && sources.error === null && <p>{m.basisSourcesEmpty}</p>}
        {rows.map((s) => {
          const checked = selectedIds.has(s.sourceRevisionId);
          return (
            <div key={s.sourceRevisionId}>
              <label className="settings-check">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!checked && state.atCap}
                  onChange={() => controller.toggleSource(s)}
                />
                {" "}{s.code} — {s.name} ({m.basisRevision} {s.revision})
                {inactiveIds.has(s.sourceRevisionId) && <strong> — {m.basisSourceInactive}</strong>}
              </label>
            </div>
          );
        })}
        {state.atCap && <p>{m.basisCapHint}</p>}
        {sources.loading && <p>{desktopMessages.loading}</p>}
        {sources.nextCursor !== null && !sources.capped && (
          <button type="button" className="button small" disabled={sources.loading} onClick={() => void controller.loadMore()}>{m.basisLoadMore}</button>
        )}
      </fieldset>
      <div>
        <label className="field">
          {m.basisEffectiveDate}
          <input
            type="date"
            value={state.effectiveDate}
            disabled={state.saving}
            aria-invalid={dateError !== undefined}
            aria-describedby={dateError !== undefined ? dateErrorId : undefined}
            onChange={(e) => controller.setEffectiveDate(e.target.value)}
          />
        </label>
        {dateError !== undefined && <Notice tone="red"><span id={dateErrorId}>{dateError}</span></Notice>}
      </div>
      <div>
        <label className="field">
          {m.basisAssumptions}
          <textarea
            value={state.assumptions}
            disabled={state.saving}
            aria-invalid={assumptionsError !== undefined}
            aria-describedby={assumptionsError !== undefined ? assumptionsErrorId : undefined}
            onChange={(e) => controller.setAssumptions(e.target.value)}
          />
        </label>
        {assumptionsError !== undefined && <Notice tone="red"><span id={assumptionsErrorId}>{assumptionsError}</span></Notice>}
      </div>
      <button type="submit" className="button primary" disabled={!state.canSubmit}>{state.saving ? m.basisProposing : m.basisPropose}</button>
    </form>
  );
}

import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { formatInZone } from "../format-time.js";
import { desktopMessages } from "../messages.js";
import type { PreferencesStore } from "../preferences-store.js";
import { BasisProposeForm } from "./basis-propose.js";
import type { BasisProposeApi } from "./basis-propose-controller.js";
import { BasisDecisionController, type BasisDecision, type BasisDecisionApi, type BasisReloadSink } from "./basis-decision-controller.js";
import { BasisVersionsController, type BasisVersionItem, type BasisVersionsApi } from "./basis-versions-controller.js";
import { Badge, type Tone, EmptyState, Notice } from "../ui/components.js";
import "./project-settings.css";
import { basisStateLabels, projectSettingsMessages as m } from "./project-settings-messages.js";

// Basis state -> badge tone; unknown states stay gray with their own text.
const stateTones: Readonly<Record<string, Tone>> = {
  APPROVED: "green",
  APPROVED_ACTIVE: "green",
  PROPOSED: "amber",
  IN_REVIEW: "amber",
  SUPERSEDED: "gray",
  REJECTED: "red",
};
const stateTone = (state: string): Tone => (Object.hasOwn(stateTones, state) ? stateTones[state]! : "gray");

const ASSUMPTIONS_MAX = 80;
const CREATED_BY_PREFIX = 8;

/** Label text (never colour alone); unknown future states render raw with a neutral label. */
export function basisStateLabel(state: string): string {
  return Object.hasOwn(basisStateLabels, state) ? basisStateLabels[state]! : `${state} (${m.basisUnknownState})`;
}

const truncate = (text: string): string => (text.length > ASSUMPTIONS_MAX ? `${text.slice(0, ASSUMPTIONS_MAX)}…` : text);

const RETRYABLE_CODES: ReadonlySet<string> = new Set(["OFFLINE", "DEADLINE_EXCEEDED", "INTERNAL"]);

/** One controller per project; disposed on project change and when the section unmounts (sign-out). */
export function BasisVersionsSection({ api, projectId, userId, preferences, blocked, canSubmit }: {
  api: BasisVersionsApi & BasisProposeApi & BasisDecisionApi;
  projectId: string;
  userId: string | null | undefined;
  preferences: PreferencesStore;
  blocked: boolean;
  canSubmit: () => boolean;
}) {
  const [session, setSession] = useState<{ api: BasisVersionsApi & BasisProposeApi & BasisDecisionApi; projectId: string; controller: BasisVersionsController } | null>(null);
  useEffect(() => {
    const controller = new BasisVersionsController(api, projectId);
    setSession({ api, projectId, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId]);
  if (session === null || session.api !== api || session.projectId !== projectId) return <p>{desktopMessages.loading}</p>;
  return <BasisVersionsContent controller={session.controller} api={api} projectId={projectId} userId={userId} preferences={preferences} blocked={blocked} canSubmit={canSubmit} />;
}

function BasisVersionsContent({ controller, api, projectId, userId, preferences, blocked, canSubmit }: {
  controller: BasisVersionsController;
  api: BasisProposeApi & BasisDecisionApi;
  projectId: string;
  userId: string | null | undefined;
  preferences: PreferencesStore;
  blocked: boolean;
  canSubmit: () => boolean;
}) {
  const list = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { timezoneDisplay: timeZone } = useSyncExternalStore(preferences.subscribe, preferences.getState, preferences.getState);
  // A decision's reload unmounts its row and form, so its outcome is announced here instead.
  const [decisionNotice, setDecisionNotice] = useState("");
  const decisionSink = useMemo<BasisReloadSink>(() => ({
    reload: (notice) => {
      setDecisionNotice(notice);
      return controller.reload();
    },
  }), [controller]);
  return (
    <>
      <div role="status" aria-live="polite">{decisionNotice !== "" && <Notice tone="amber">{decisionNotice}</Notice>}</div>
      <BasisProposeForm api={api} projectId={projectId} basis={controller} blocked={blocked} canSubmit={canSubmit} />
      {list.error !== null && (
        <>
          <Notice tone="red">{RETRYABLE_CODES.has(list.error) ? m.basisRetryable : m.basisLoadFailed}</Notice>
          <button type="button" className="button small" onClick={() => void controller.reload()}>{m.basisReload}</button>
        </>
      )}
      {list.items.length > 0 && (
        <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">{m.basisColSequence}</th>
              <th scope="col">{m.basisColState}</th>
              <th scope="col">{m.basisColEffectiveDate}</th>
              <th scope="col">{m.basisColSources}</th>
              <th scope="col">{m.basisColAssumptions}</th>
              <th scope="col">{m.basisColCreatedBy}</th>
              <th scope="col">{m.basisColCreatedAt}</th>
              <th scope="col">{m.basisColActions}</th>
            </tr>
          </thead>
          <tbody>
            {list.items.map((b) => (
              <BasisRow key={b.id} item={b} userId={userId} timeZone={timeZone} api={api} projectId={projectId} basis={decisionSink} blocked={blocked} canSubmit={canSubmit} />
            ))}
          </tbody>
        </table>
        </div>
      )}
      {!list.loading && list.items.length === 0 && list.error === null && <EmptyState title={m.basisEmpty} />}
      {list.notice !== null && <Notice tone="amber">{list.notice}</Notice>}
      {list.loading && <p>{desktopMessages.loading}</p>}
      {list.nextCursor !== null && !list.capped && (
        <div className="table-bottom settings-bottom">
          <button type="button" className="button small" disabled={list.loading} onClick={() => void controller.loadMore()}>{m.basisLoadMore}</button>
        </div>
      )}
    </>
  );
}

function BasisRow({ item, userId, timeZone, api, projectId, basis, blocked, canSubmit }: {
  item: BasisVersionItem;
  userId: string | null | undefined;
  timeZone: string;
  api: BasisDecisionApi;
  projectId: string;
  basis: BasisReloadSink;
  blocked: boolean;
  canSubmit: () => boolean;
}) {
  const [decision, setDecision] = useState<BasisDecision | null>(null);
  const isOwn = userId !== null && userId !== undefined && item.createdBy === userId;
  // UI convenience only: the server enforces dual control. With no known user the server decides.
  const canDecide = item.state === "IN_REVIEW" && !isOwn;
  return (
    <>
      <tr>
        <td>{item.sequence}</td>
        <td><Badge tone={stateTone(item.state)}>{basisStateLabel(item.state)}</Badge></td>
        <td>{item.effectiveDate}</td>
        <td>{item.sourceRevisionIds.length}</td>
        <td title={item.assumptions ?? undefined}>{item.assumptions === null ? m.basisNoValue : truncate(item.assumptions)}</td>
        <td>{isOwn ? m.basisYou : <span title={item.createdBy}>{item.createdBy.slice(0, CREATED_BY_PREFIX)}</span>}</td>
        <td><time dateTime={item.createdAt}>{formatInZone(item.createdAt, timeZone)}</time></td>
        <td>
          {canDecide && (
            <div className="settings-basis-actions">
              <button type="button" className="button small" aria-pressed={decision === "APPROVE"} onClick={() => setDecision("APPROVE")}>{m.basisApprove}</button>
              <button type="button" className="button small danger" aria-pressed={decision === "REJECT"} onClick={() => setDecision("REJECT")}>{m.basisReject}</button>
            </div>
          )}
        </td>
      </tr>
      {canDecide && decision !== null && (
        <tr>
          <td colSpan={8}>
            {/* keyed by decision: switching decision discards the note and the intent */}
            <DecisionForm key={decision} api={api} projectId={projectId} item={item} decision={decision} basis={basis} blocked={blocked} canSubmit={canSubmit} />
          </td>
        </tr>
      )}
    </>
  );
}

function DecisionForm({ api, projectId, item, decision, basis, blocked, canSubmit }: {
  api: BasisDecisionApi;
  projectId: string;
  item: BasisVersionItem;
  decision: BasisDecision;
  basis: BasisReloadSink;
  blocked: boolean;
  canSubmit: () => boolean;
}) {
  const [controller, setController] = useState<BasisDecisionController | null>(null);
  useEffect(() => {
    const c = new BasisDecisionController(api, projectId, item, decision, basis, { canSubmit });
    setController(c);
    return () => c.dispose();
  }, [api, projectId, item, decision, basis, canSubmit]);
  useEffect(() => {
    controller?.refreshAvailability();
  }, [controller, blocked]);
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <DecisionContent controller={controller} decision={decision} blocked={blocked} />;
}

function DecisionContent({ controller, decision, blocked }: { controller: BasisDecisionController; decision: BasisDecision; blocked: boolean }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const id = useId();
  const errorId = `${id}-note-error`;
  let status = state.message ?? "";
  if (!status && state.saving) status = m.basisDecisionSaving;
  if (!status && blocked) status = m.basisDecisionOffline;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <div role="status" aria-live="polite">{status !== "" && <Notice tone="amber">{status}</Notice>}</div>
      <label className="field">
        {m.basisDecisionNote}
        <textarea
          value={state.note}
          disabled={state.saving || state.done}
          aria-invalid={state.noteError !== null}
          aria-describedby={state.noteError !== null ? errorId : undefined}
          onChange={(e) => controller.setNote(e.target.value)}
        />
      </label>
      {state.noteError !== null && <Notice tone="red"><span id={errorId}>{state.noteError}</span></Notice>}
      <button type="submit" className="button small primary" disabled={!state.canSubmit}>
        {decision === "APPROVE" ? m.basisDecisionConfirmApprove : m.basisDecisionConfirmReject}
      </button>
    </form>
  );
}

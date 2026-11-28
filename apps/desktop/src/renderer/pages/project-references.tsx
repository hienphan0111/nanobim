import { Fragment, useEffect, useId, useState, useSyncExternalStore } from "react";
import { knowledgeBadge } from "@mach-bim/document-core/src/reference-approval.js";
import { Badge, EmptyState, Notice, Panel, type Tone } from "../ui/components.js";
import { Icon } from "../ui/icons.js";
import "./revit-files.css";
import { desktopMessages } from "../messages.js";
import {
  ProjectReferencesController,
  REFERENCE_STATES,
  type ProjectReferencesApi,
  type ReferenceItem,
} from "./project-references-controller.js";
import type { ReferenceListSink } from "./reference-create-controller.js";
import { ReferenceCreateForm } from "./reference-create.js";
import {
  ReferenceDecisionController,
  type ReferenceDecision,
  type ReferenceDecisionApi,
  type ReferenceDecisionRow,
} from "./reference-decision-controller.js";
import { ReferenceArchiveController, type ReferenceArchiveApi, type ReferenceArchiveRow } from "./reference-archive-controller.js";
import { projectReferencesMessages as m } from "./project-references-messages.js";

/** Label text (never colour alone); unknown future states render raw with a neutral suffix. */
export function referenceStateLabel(state: string): string {
  return Object.hasOwn(m.states, state) ? m.states[state]! : `${state} (${m.unknownState})`;
}

/** Localized category; unknown values render raw. */
export function referenceCategoryLabel(category: string): string {
  return Object.hasOwn(m.categories, category) ? m.categories[category]! : category;
}

/** Absent value is "—"; the date stays the raw YYYY-MM-DD string (no timezone conversion). */
export function formatOptional(value: string | undefined | null): string {
  return value === undefined || value === null || value === "" ? m.noValue : value;
}

const STATE_TONES: Readonly<Record<string, Tone>> = {
  DRAFT: "gray",
  IN_REVIEW: "amber",
  APPROVED_ACTIVE: "green",
  APPROVED: "green",
  SUPERSEDED: "gray",
  ARCHIVED: "gray",
  REJECTED: "red",
};

/** Badge tone for a reference state; unknown codes are neutral gray. */
export function referenceStateTone(state: string): Tone {
  return Object.hasOwn(STATE_TONES, state) ? STATE_TONES[state]! : "gray";
}

export function ProjectReferencesView({ api, projectId, userId = null }: { api: ProjectReferencesApi; projectId: string; userId?: string | null }) {
  const [session, setSession] = useState<{
    api: ProjectReferencesApi;
    projectId: string;
    controller: ProjectReferencesController;
  } | null>(null);
  useEffect(() => {
    const controller = new ProjectReferencesController(api, projectId);
    setSession({ api, projectId, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId]);
  if (session === null || session.api !== api || session.projectId !== projectId) {
    return <p>{desktopMessages.loading}</p>;
  }
  return <ProjectReferencesContent controller={session.controller} api={api} projectId={projectId} userId={userId} />;
}

function ProjectReferencesContent({ controller, api, projectId, userId }: {
  controller: ProjectReferencesController;
  api: ProjectReferencesApi;
  projectId: string;
  userId: string | null;
}) {
  const { list, searchTooLong, status, notice } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);
  // One row form at a time; a changed project or unmount discards it with its controller.
  const [open, setOpen] = useState<OpenForm | null>(null);
  return (
    <Panel
      title={m.title}
      actions={
        !creating ? (
          <button type="button" className="button primary small" onClick={() => setCreating(true)}>
            {m.create}
          </button>
        ) : undefined
      }
    >
      <div role="status" aria-live="polite">{notice ?? ""}</div>
      {creating && (
        <ReferenceCreateForm
          api={api}
          projectId={projectId}
          userId={userId}
          references={controller}
          onClose={() => setCreating(false)}
        />
      )}
      <form
        className="revit-search"
        onSubmit={(e) => {
          e.preventDefault();
          void controller.setSearch(q);
        }}
      >
        <div className="search">
          <Icon name="search" />
          <input type="search" aria-label={m.search} placeholder={m.search} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <button type="submit" className="button">{m.searchAction}</button>
        <label className="check-label">
          {m.statusFilter}
          <select className="filter" value={status} onChange={(e) => void controller.setStatus(e.target.value)}>
            <option value="">{m.statusAll}</option>
            {REFERENCE_STATES.map((s) => (
              <option key={s} value={s}>
                {referenceStateLabel(s)}
              </option>
            ))}
          </select>
        </label>
        {searchTooLong && <Notice tone="red">{m.searchTooLong}</Notice>}
      </form>
      {list.error !== null && <Notice tone="red">{m.loadFailed} ({list.error})</Notice>}
      {list.error !== null && (
        <button type="button" className="button small" onClick={() => void controller.reload()}>
          {m.reload}
        </button>
      )}
      {!searchTooLong && (
        <>
          <div className="table-scroll">
            <ReferenceTable
              items={list.items}
              decisions={{ api, projectId, userId, references: controller, open, setOpen }}
            />
          </div>
          {!list.loading && list.items.length === 0 && list.error === null && <EmptyState title={m.empty} />}
          {list.notice !== null && <p>{list.notice}</p>}
          {list.loading && <p>{desktopMessages.loading}</p>}
          {list.nextCursor !== null && !list.capped && (
            <div className="table-bottom">
              <button type="button" className="button small" disabled={list.loading} onClick={() => void controller.loadMore()}>
                {m.loadMore}
              </button>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

export type OpenForm = { id: string; decision: ReferenceDecision | "ARCHIVE" };

export interface ReferenceDecisionContext {
  api: ReferenceDecisionApi & ReferenceArchiveApi;
  projectId: string;
  userId: string | null;
  references: ReferenceListSink;
  open: OpenForm | null;
  setOpen: (open: OpenForm | null) => void;
}

export function ReferenceTable({ items, decisions }: { items: readonly ReferenceItem[]; decisions?: ReferenceDecisionContext }) {
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th scope="col">{m.colCode}</th>
          <th scope="col">{m.colTitle}</th>
          <th scope="col">{m.colCategory}</th>
          <th scope="col">{m.colDiscipline}</th>
          <th scope="col">{m.colEffectiveDate}</th>
          <th scope="col">{m.colState}</th>
          <th scope="col">{m.colKnowledge}</th>
          {decisions && <th scope="col">{m.colActions}</th>}
        </tr>
      </thead>
      <tbody>
        {items.map((r) => {
          // UI convenience only: the server enforces dual control (the list has no createdBy).
          const canDecide = decisions !== undefined && r.state === "IN_REVIEW" && !(decisions.userId !== null && r.ownerId === decisions.userId);
          const canArchive = decisions !== undefined && ARCHIVABLE.has(r.state);
          const open = decisions?.open?.id === r.id ? decisions.open.decision : null;
          const decision = canDecide && open !== null && open !== "ARCHIVE" ? open : null;
          const archiving = canArchive && open === "ARCHIVE";
          return (
            <Fragment key={r.id}>
              <tr>
                <td>{r.code}</td>
                <td>{r.title}</td>
                <td>{referenceCategoryLabel(r.category)}</td>
                <td>{formatOptional(r.discipline)}</td>
                <td>{formatOptional(r.effectiveDate)}</td>
                <td><Badge tone={referenceStateTone(r.state)}>{referenceStateLabel(r.state)}</Badge></td>
                <td><Badge tone={knowledgeTone(knowledgeBadge(r))}>{m[knowledgeBadge(r)]}</Badge></td>
                {decisions && (
                  <td>
                    {canDecide && (
                      <>
                        <button type="button" className="button small" aria-pressed={decision === "APPROVE"} onClick={() => decisions.setOpen({ id: r.id, decision: "APPROVE" })}>{m.approve}</button>
                        {" "}
                        <button type="button" className="button small danger" aria-pressed={decision === "REJECT"} onClick={() => decisions.setOpen({ id: r.id, decision: "REJECT" })}>{m.reject}</button>
                      </>
                    )}
                    {canArchive && (
                      <>
                        {canDecide && " "}
                        <button type="button" className="button small danger" aria-pressed={archiving} onClick={() => decisions.setOpen({ id: r.id, decision: "ARCHIVE" })}>{m.archive}</button>
                      </>
                    )}
                  </td>
                )}
              </tr>
              {decisions && archiving && (
                <tr>
                  <td colSpan={8} className="revit-row-form">
                    <ArchiveForm ctx={decisions} row={r} />
                  </td>
                </tr>
              )}
              {decisions && decision !== null && (
                <tr>
                  <td colSpan={8} className="revit-row-form">
                    {/* keyed by decision: switching decision discards the note and the intent */}
                    <DecisionForm key={decision} ctx={decisions} row={r} decision={decision} />
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

const KNOWLEDGE_TONES: Readonly<Record<string, Tone>> = { published: "green", notPublished: "gray" };

function knowledgeTone(key: string): Tone {
  return Object.hasOwn(KNOWLEDGE_TONES, key) ? KNOWLEDGE_TONES[key]! : "gray";
}

const ARCHIVABLE: ReadonlySet<string> = new Set(["DRAFT", "IN_REVIEW", "APPROVED_ACTIVE"]);

function DecisionForm({ ctx, row, decision }: { ctx: ReferenceDecisionContext; row: ReferenceDecisionRow; decision: ReferenceDecision }) {
  const [controller, setController] = useState<ReferenceDecisionController | null>(null);
  const { api, projectId, references } = ctx;
  const { id, code, etag, sourceRevisionId, ownerId } = row;
  useEffect(() => {
    const c = new ReferenceDecisionController(api, projectId, { id, code, etag, sourceRevisionId, ownerId }, decision, references);
    setController(c);
    return () => c.dispose();
  }, [api, projectId, id, code, etag, sourceRevisionId, ownerId, decision, references]);
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <DecisionContent controller={controller} decision={decision} />;
}

function DecisionContent({ controller, decision }: { controller: ReferenceDecisionController; decision: ReferenceDecision }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const id = useId();
  const errorId = `${id}-note-error`;
  const status = state.message ?? (state.saving ? m.decisionSaving : "");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <div role="status" aria-live="polite">{status}</div>
      <label className="field">
        {m.decisionNote}
        <textarea
          value={state.note}
          disabled={state.saving || state.done}
          aria-invalid={state.noteError !== null}
          aria-describedby={state.noteError !== null ? errorId : undefined}
          onChange={(e) => controller.setNote(e.target.value)}
        />
      </label>
      {state.noteError !== null && <small id={errorId} className="field-error">{state.noteError}</small>}
      <button type="submit" className="button primary small" disabled={!state.canSubmit}>
        {decision === "APPROVE" ? m.decisionConfirmApprove : m.decisionConfirmReject}
      </button>
    </form>
  );
}

function ArchiveForm({ ctx, row }: { ctx: ReferenceDecisionContext; row: ReferenceArchiveRow }) {
  const [controller, setController] = useState<ReferenceArchiveController | null>(null);
  const { api, projectId, references } = ctx;
  const { id, code, etag, state } = row;
  useEffect(() => {
    const c = new ReferenceArchiveController(api, projectId, { id, code, etag, state }, references);
    setController(c);
    return () => c.dispose();
  }, [api, projectId, id, code, etag, state, references]);
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <ArchiveContent controller={controller} state={state} />;
}

function ArchiveContent({ controller, state: rowState }: { controller: ReferenceArchiveController; state: string }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const id = useId();
  const errorId = `${id}-reason-error`;
  const status = state.message ?? (state.saving ? m.decisionSaving : "");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <div role="status" aria-live="polite">{status}</div>
      {rowState === "APPROVED_ACTIVE" && <Notice tone="amber">{m.archiveBasisWarning}</Notice>}
      <label className="field">
        {m.archiveReason}
        <textarea
          value={state.reason}
          disabled={state.saving || state.done}
          aria-invalid={state.reasonError !== null}
          aria-describedby={state.reasonError !== null ? errorId : undefined}
          onChange={(e) => controller.setReason(e.target.value)}
        />
      </label>
      {state.reasonError !== null && <small id={errorId} className="field-error">{state.reasonError}</small>}
      <button type="submit" className="button danger small" disabled={!state.canSubmit}>
        {m.archiveConfirm}
      </button>
    </form>
  );
}

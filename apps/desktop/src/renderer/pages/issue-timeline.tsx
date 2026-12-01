import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Notice, PersonName } from "../ui/components.js";
import { formatInZone } from "../format-time.js";
import {
  IssueEvidenceController,
  IssueTimelineController,
  type IssueActivityEntry,
  type IssueEvidenceApi,
  type IssueTimelineApi,
} from "./issue-timeline-controller.js";
import { issueTimelineMessages as m } from "./issue-timeline-messages.js";
import type { PersonLabel } from "./member-directory.js";

export function activitySentence(kind: IssueActivityEntry["kind"], actor: string): string {
  return m.kinds[kind].replace("{actor}", actor);
}

export function IssueTimeline({
  controller,
  evidence,
  timezone,
  person,
  creationImages = [],
}: {
  controller: IssueTimelineController;
  evidence: IssueEvidenceController;
  timezone: string;
  person: (userId: string) => PersonLabel;
  /** issue.attachmentRevisionIds: shown on the CREATED entry. */
  creationImages?: readonly string[];
}) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [viewing, setViewing] = useState<{ id: string; opener: HTMLElement | null } | null>(null);
  return (
    <section aria-label={m.title} className="issue-section issue-timeline">
      <h3>{m.title}</h3>
      {s.status === "loading" && <p className="muted">{m.loading}</p>}
      {s.status === "error" && (
        <Notice tone="red">
          {m.loadFailed}{" "}
          <button type="button" className="button small" onClick={() => void controller.load()}>{m.retry}</button>
        </Notice>
      )}
      {s.status === "ready" && s.entries.length === 0 && <p className="muted">{m.empty}</p>}
      {s.entries.length > 0 && (
        <div className="thread" role="list" aria-label={m.title}>
          {s.entries.map((e) => (
            <TimelineEntry
              key={e.id}
              entry={e}
              timezone={timezone}
              person={person}
              evidence={evidence}
              images={e.kind === "CREATED" ? [...creationImages, ...e.evidenceRevisionIds] : e.evidenceRevisionIds}
              onOpen={(id, opener) => setViewing({ id, opener })}
            />
          ))}
        </div>
      )}
      {s.moreFailed && <Notice tone="red">{m.loadFailed}</Notice>}
      {s.nextCursor !== null && (
        <button type="button" className="button small" disabled={s.loadingMore} onClick={() => void controller.loadMore()}>
          {s.loadingMore ? m.loadingMore : m.loadMore}
        </button>
      )}
      {viewing !== null && (
        <ImageDialog evidence={evidence} id={viewing.id} opener={viewing.opener} onClose={() => setViewing(null)} />
      )}
    </section>
  );
}

function TimelineEntry({ entry: e, timezone, person, evidence, images, onOpen }: {
  entry: IssueActivityEntry;
  timezone: string;
  person: (userId: string) => PersonLabel;
  evidence: IssueEvidenceController;
  images: readonly string[];
  onOpen: (id: string, opener: HTMLElement | null) => void;
}) {
  const actor: PersonLabel = e.actorId === null ? { text: m.unknownActor } : person(e.actorId);
  const [before, after] = m.kinds[e.kind].split("{actor}");
  return (
    <div className="thread-item" role="listitem">
      <span className="thread-dot" />
      <div>
        <div className="thread-meta">
          <strong>{before}<PersonName {...actor} />{after}</strong>
          <time dateTime={e.at}>{formatInZone(e.at, timezone)}</time>
        </div>
        {e.note !== "" && <p>{e.note}</p>}
        {(e.previousAssigneeId !== null || e.newAssigneeId !== null) && (
          <p className="muted">
            {m.assigneeChange}:{" "}
            {e.previousAssigneeId === null ? m.assigneeNone : <PersonName {...person(e.previousAssigneeId)} />}
            {" → "}
            {e.newAssigneeId === null ? m.assigneeNone : <PersonName {...person(e.newAssigneeId)} />}
          </p>
        )}
        {e.changedFields.length > 0 && (
          <p className="muted">{m.changedFields}: {e.changedFields.map((f) => m.fields[f]).join(", ")}</p>
        )}
        {images.length > 0 && (
          <div className="issue-evidence" role="group" aria-label={m.evidence}>
            {images.map((id) => <Thumbnail key={id} evidence={evidence} id={id} onOpen={onOpen} />)}
          </div>
        )}
      </div>
    </div>
  );
}

function Thumbnail({ evidence, id, onOpen }: {
  evidence: IssueEvidenceController;
  id: string;
  onOpen: (id: string, opener: HTMLElement | null) => void;
}) {
  useSyncExternalStore(evidence.subscribe, evidence.getSnapshot, evidence.getSnapshot);
  const ref = useRef<HTMLButtonElement>(null);
  const state = evidence.get(id);
  // Released thumbnails (state undefined again) reload when seen; a failed one waits for a click.
  useEffect(() => {
    const el = ref.current;
    if (el === null || state !== undefined) return;
    if (typeof IntersectionObserver === "undefined") {
      void evidence.load(id);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((x) => x.isIntersecting)) {
        io.disconnect();
        void evidence.load(id);
      }
    });
    io.observe(el);
    return () => io.disconnect();
  }, [evidence, id, state]);
  return (
    <button
      ref={ref}
      type="button"
      className="issue-evidence-thumb"
      aria-label={m.thumbOpen}
      onClick={() => {
        if (state?.kind === "error") void evidence.retry(id);
        else onOpen(id, ref.current);
      }}
    >
      {state?.kind === "ready" ? <img src={state.url} alt={m.thumbAlt} /> : <span className="muted">{state?.kind === "error" ? m.thumbFailed : m.thumbLoading}</span>}
    </button>
  );
}

const FOCUSABLE = "button, [href], input, textarea, select, [tabindex]:not([tabindex='-1'])";

function ImageDialog({ evidence, id, opener, onClose }: {
  evidence: IssueEvidenceController;
  id: string;
  opener: HTMLElement | null;
  onClose: () => void;
}) {
  useSyncExternalStore(evidence.subscribe, evidence.getSnapshot, evidence.getSnapshot);
  const ref = useRef<HTMLDivElement>(null);
  const state = evidence.get(id);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    return () => opener?.focus();
  }, [opener]);
  useEffect(() => {
    if (state === undefined) void evidence.load(id);
  }, [evidence, id, state]);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={m.dialogTitle}
        className="modal issue-image-dialog"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          } else if (e.key === "Tab") {
            const items = [...(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
            if (items.length === 0) return;
            const first = items[0]!;
            const last = items[items.length - 1]!;
            const active = document.activeElement;
            if (e.shiftKey && (active === first || !ref.current?.contains(active))) {
              e.preventDefault();
              last.focus();
            } else if (!e.shiftKey && (active === last || !ref.current?.contains(active))) {
              e.preventDefault();
              first.focus();
            }
          }
        }}
      >
        <h3>{m.dialogTitle}</h3>
        {state?.kind === "ready" ? <img src={state.url} alt={m.thumbAlt} /> : <p className="muted">{state?.kind === "error" ? m.thumbFailed : m.thumbLoading}</p>}
        <button type="button" className="button small" onClick={onClose}>{m.dialogClose}</button>
      </div>
    </div>
  );
}

/** Owns the timeline and evidence controllers of one issue; both are released with the detail. */
export function IssueTimelineSection({ api, controller, projectId, issueId, ...rest }: {
  api: IssueEvidenceApi;
  controller: IssueTimelineController;
  projectId: string;
  issueId: string;
  timezone: string;
  person: (userId: string) => PersonLabel;
  creationImages?: readonly string[];
}) {
  const [evidence, setEvidence] = useState<IssueEvidenceController | null>(null);
  useEffect(() => {
    const c = new IssueEvidenceController(api, projectId, issueId);
    setEvidence(c);
    return () => c.dispose();
  }, [api, projectId, issueId]);
  if (evidence === null) return null;
  return <IssueTimeline controller={controller} evidence={evidence} {...rest} />;
}

export type { IssueTimelineApi };

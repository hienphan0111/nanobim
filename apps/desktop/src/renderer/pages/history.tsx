import { useEffect, useState, useSyncExternalStore } from "react";
import { isInvalidCursorError } from "../keyset-list.js";
import { formatZoned } from "../format-time.js";
import { desktopMessages } from "../messages.js";
import type { PageProps } from "./registry.js";
import { HistoryController, type AuditItem, type HistoryApi } from "./history-controller.js";
import { Badge, type Tone, EmptyState, Notice, PageHeading, Panel } from "../ui/components.js";
import { Icon } from "../ui/icons.js";
import { historyMessages as m } from "./history-messages.js";
import "./history.css";

// Outcome code -> badge tone; unknown codes stay gray with their own text.
const outcomeTones: Readonly<Record<string, Tone>> = {
  SUCCESS: "green",
  ALLOWED: "green",
  DENIED: "red",
  FAILURE: "red",
  FAILED: "red",
  ERROR: "red",
};
const outcomeTone = (outcome: string): Tone => outcomeTones[outcome] ?? "gray";

/** Date and time (yyyy-mm-dd hh:mm:ss) in the project's timezone, never the OS zone. */
export function formatOccurredAt(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return formatZoned(date, timeZone);
  } catch {
    return iso;
  }
}

export function HistoryPage({ api, project }: { api: HistoryApi; project: PageProps["project"] }) {
  const current = useSyncExternalStore(project.subscribe, project.getState, project.getState);
  if (current === null) {
    return (
      <>
        <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
        <EmptyState title={m.selectProjectHint}>
          <a href="#/project-management">{m.selectProject}</a>
        </EmptyState>
      </>
    );
  }
  return <HistoryView key={current.projectId} api={api} projectId={current.projectId} timezone={current.timezone} />;
}

export function HistoryView({ api, projectId, timezone }: { api: HistoryApi; projectId: string; timezone: string }) {
  const [session, setSession] = useState<{ api: HistoryApi; projectId: string; controller: HistoryController } | null>(
    null,
  );
  useEffect(() => {
    // Each effect setup owns its controller, including Strict Mode's effect replay.
    const controller = new HistoryController(api, projectId);
    setSession({ api, projectId, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId]);
  if (session === null || session.api !== api || session.projectId !== projectId) {
    return <p>{desktopMessages.loading}</p>;
  }
  return <HistoryContent controller={session.controller} timezone={timezone} />;
}

function HistoryContent({ controller, timezone }: { controller: HistoryController; timezone: string }) {
  const { list, searchTooLong } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [q, setQ] = useState("");
  return (
    <>
      <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
      <Panel
        label={m.title}
        actions={
          <form
            className="history-search"
            onSubmit={(e) => {
              e.preventDefault();
              void controller.setSearch(q);
            }}
          >
            <div className="search">
              <Icon name="search" />
              <label className="sr" htmlFor="history-search">
                {m.search}
              </label>
              <input id="history-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <button type="submit" className="button small">
              {m.searchAction}
            </button>
          </form>
        }
      >
        {searchTooLong && <Notice tone="red">{m.searchTooLong}</Notice>}
        {list.error !== null && (
          <Notice tone="red">
            {m.loadFailed} ({list.error})
          </Notice>
        )}
        {isInvalidCursorError(list.error) && (
          <button type="button" className="button small" onClick={() => void controller.reload()}>
            {m.reload}
          </button>
        )}
        {!searchTooLong && (
          <>
            <HistoryTimeline items={list.items} timezone={timezone} />
            {!list.loading && list.items.length === 0 && list.error === null && <EmptyState title={m.empty} />}
            {list.notice !== null && <Notice>{list.notice}</Notice>}
            {list.loading && <p className="muted">{desktopMessages.loading}</p>}
          </>
        )}
      </Panel>
      {!searchTooLong && list.nextCursor !== null && !list.capped && (
        <div className="table-bottom history-bottom">
          <button type="button" className="button small" disabled={list.loading} onClick={() => void controller.loadMore()}>
            {m.loadMore}
          </button>
        </div>
      )}
    </>
  );
}

export function HistoryTimeline({ items, timezone }: { items: readonly AuditItem[]; timezone: string }) {
  if (items.length === 0) return null;
  return (
    <div className="thread" role="list" aria-label={m.timelineLabel}>
      {items.map((i) => (
        <div className="thread-item" role="listitem" key={i.id}>
          <span className="thread-dot" />
          <div>
            <div className="thread-meta">
              <strong>{i.actorId}</strong>
              <time dateTime={i.occurredAt}>{formatOccurredAt(i.occurredAt, timezone)}</time>
            </div>
            <b>{i.action}</b>
            <dl className="history-facts">
              <dt>{m.colEntity}</dt>
              <dd>{i.entityId}</dd>
              <dt>{m.colRevision}</dt>
              <dd>{i.entityRevision}</dd>
              <dt>{m.colOutcome}</dt>
              <dd>
                <Badge tone={outcomeTone(i.outcome)}>{i.outcome}</Badge>
              </dd>
              <dt>{m.colCorrelation}</dt>
              <dd>{i.correlationId}</dd>
            </dl>
          </div>
        </div>
      ))}
    </div>
  );
}

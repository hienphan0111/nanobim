import { useEffect, useState, useSyncExternalStore } from "react";
import { isInvalidCursorError } from "../keyset-list.js";
import { desktopMessages } from "../messages.js";
import type { PageProps } from "./registry.js";
import { HistoryController, type AuditItem, type HistoryApi } from "./history-controller.js";
import { historyMessages as m } from "./history-messages.js";

/** Date and time (yyyy-mm-dd hh:mm:ss) in the project's timezone, never the OS zone. */
export function formatOccurredAt(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-GB", {
        timeZone,
        calendar: "gregory",
        numberingSystem: "latn",
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
        .formatToParts(date)
        .map((x) => [x.type, x.value]),
    );
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  } catch {
    return iso;
  }
}

export function HistoryPage({ api, project }: { api: HistoryApi; project: PageProps["project"] }) {
  const current = useSyncExternalStore(project.subscribe, project.getState, project.getState);
  if (current === null) {
    return (
      <section>
        <h2>{m.title}</h2>
        <p>{m.selectProjectHint}</p>
        <a href="#/project-management">{m.selectProject}</a>
      </section>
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
    <section>
      <h2>{m.title}</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void controller.setSearch(q);
        }}
      >
        <label>
          {m.search}
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <button type="submit">{m.searchAction}</button>
        {searchTooLong && <p role="alert">{m.searchTooLong}</p>}
      </form>
      {list.error !== null && <p role="alert">{m.loadFailed} ({list.error})</p>}
      {isInvalidCursorError(list.error) && (
        <button type="button" onClick={() => void controller.reload()}>
          {m.reload}
        </button>
      )}
      {!searchTooLong && (
        <>
          <HistoryTable items={list.items} timezone={timezone} />
          {!list.loading && list.items.length === 0 && list.error === null && <p>{m.empty}</p>}
          {list.notice !== null && <p>{list.notice}</p>}
          {list.loading && <p>{desktopMessages.loading}</p>}
          {list.nextCursor !== null && !list.capped && (
            <button type="button" disabled={list.loading} onClick={() => void controller.loadMore()}>
              {m.loadMore}
            </button>
          )}
        </>
      )}
    </section>
  );
}

export function HistoryTable({ items, timezone }: { items: readonly AuditItem[]; timezone: string }) {
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">{m.colOccurredAt}</th>
          <th scope="col">{m.colActor}</th>
          <th scope="col">{m.colAction}</th>
          <th scope="col">{m.colEntity}</th>
          <th scope="col">{m.colRevision}</th>
          <th scope="col">{m.colOutcome}</th>
          <th scope="col">{m.colCorrelation}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((i) => (
          <tr key={i.id}>
            <td>{formatOccurredAt(i.occurredAt, timezone)}</td>
            <td>{i.actorId}</td>
            <td>{i.action}</td>
            <td>{i.entityId}</td>
            <td>{i.entityRevision}</td>
            <td>{i.outcome}</td>
            <td>{i.correlationId}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

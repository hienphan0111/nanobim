import { useEffect, useState, useSyncExternalStore } from "react";
import { Badge, EmptyState, Notice, Panel, type Tone } from "../ui/components.js";
import { Icon } from "../ui/icons.js";
import "./revit-files.css";
import { desktopMessages } from "../messages.js";
import {
  ProjectModelsController,
  type ModelItem,
  type ProjectModelsApi,
} from "./project-models-controller.js";
import { projectModelsMessages as m } from "./project-models-messages.js";
import { OpenDocumentsSection } from "./open-documents-section.js";
import type { OpenDocumentsApi } from "./open-documents-controller.js";

/** Label text (never colour alone); unknown future states render raw with a neutral suffix. */
export function modelStateLabel(state: string): string {
  return Object.hasOwn(m.states, state) ? m.states[state]! : `${state} (${m.unknownState})`;
}

const STATE_TONES: Readonly<Record<string, Tone>> = {
  MATCHED: "green",
  UNBOUND: "gray",
  CLOSED: "gray",
  MISMATCH: "red",
  AMBIGUOUS: "amber",
  STALE: "amber",
};

/** Badge tone for a model binding state; unknown codes are neutral gray. */
export function modelStateTone(state: string): Tone {
  return Object.hasOwn(STATE_TONES, state) ? STATE_TONES[state]! : "gray";
}

export function ProjectModelsView({ api, projectId, openDocumentsApi }: { api: ProjectModelsApi; projectId: string; openDocumentsApi?: OpenDocumentsApi }) {
  const [session, setSession] = useState<{
    api: ProjectModelsApi;
    projectId: string;
    controller: ProjectModelsController;
  } | null>(null);
  useEffect(() => {
    const controller = new ProjectModelsController(api, projectId);
    setSession({ api, projectId, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId]);
  if (session === null || session.api !== api || session.projectId !== projectId) {
    return <p>{desktopMessages.loading}</p>;
  }
  return (
    <>
      {openDocumentsApi !== undefined && <OpenDocumentsSection api={openDocumentsApi} projectId={projectId} />}
      <ProjectModelsContent controller={session.controller} />
    </>
  );
}

function ProjectModelsContent({ controller }: { controller: ProjectModelsController }) {
  const { list, searchTooLong } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [q, setQ] = useState("");
  return (
    <Panel title={m.title}>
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
            <ModelTable items={list.items} />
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

export function ModelTable({ items }: { items: readonly ModelItem[] }) {
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th scope="col">{m.colName}</th>
          <th scope="col">{m.colIdentityKind}</th>
          <th scope="col">{m.colState}</th>
          <th scope="col">{m.colRevision}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((it) => (
          <tr key={it.id}>
            <td>{it.displayName}</td>
            <td>{it.identityKind}</td>
            <td><Badge tone={modelStateTone(it.state)}>{modelStateLabel(it.state)}</Badge></td>
            <td>{it.revision}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

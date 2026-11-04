import { useEffect, useState, useSyncExternalStore } from "react";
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
      {list.error !== null && (
        <button type="button" onClick={() => void controller.reload()}>
          {m.reload}
        </button>
      )}
      {!searchTooLong && (
        <>
          <ModelTable items={list.items} />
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

export function ModelTable({ items }: { items: readonly ModelItem[] }) {
  return (
    <table>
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
            <td>{modelStateLabel(it.state)}</td>
            <td>{it.revision}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

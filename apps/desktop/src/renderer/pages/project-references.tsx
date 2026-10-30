import { useEffect, useState, useSyncExternalStore } from "react";
import { knowledgeBadge } from "@mach-bim/document-core";
import { desktopMessages } from "../messages.js";
import {
  ProjectReferencesController,
  REFERENCE_STATES,
  type ProjectReferencesApi,
  type ReferenceItem,
} from "./project-references-controller.js";
import { ReferenceCreateForm } from "./reference-create.js";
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
  return (
    <section>
      <h2>{m.title}</h2>
      <div role="status" aria-live="polite">{notice ?? ""}</div>
      {!creating && (
        <button type="button" onClick={() => setCreating(true)}>
          {m.create}
        </button>
      )}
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
      <label>
        {m.statusFilter}
        <select value={status} onChange={(e) => void controller.setStatus(e.target.value)}>
          <option value="">{m.statusAll}</option>
          {REFERENCE_STATES.map((s) => (
            <option key={s} value={s}>
              {referenceStateLabel(s)}
            </option>
          ))}
        </select>
      </label>
      {list.error !== null && <p role="alert">{m.loadFailed} ({list.error})</p>}
      {list.error !== null && (
        <button type="button" onClick={() => void controller.reload()}>
          {m.reload}
        </button>
      )}
      {!searchTooLong && (
        <>
          <ReferenceTable items={list.items} />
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

export function ReferenceTable({ items }: { items: readonly ReferenceItem[] }) {
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">{m.colCode}</th>
          <th scope="col">{m.colTitle}</th>
          <th scope="col">{m.colCategory}</th>
          <th scope="col">{m.colDiscipline}</th>
          <th scope="col">{m.colEffectiveDate}</th>
          <th scope="col">{m.colState}</th>
          <th scope="col">{m.colKnowledge}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((r) => (
          <tr key={r.id}>
            <td>{r.code}</td>
            <td>{r.title}</td>
            <td>{referenceCategoryLabel(r.category)}</td>
            <td>{formatOptional(r.discipline)}</td>
            <td>{formatOptional(r.effectiveDate)}</td>
            <td>{referenceStateLabel(r.state)}</td>
            <td>{m[knowledgeBadge(r)]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isInvalidCursorError } from "../keyset-list.js";
import { desktopMessages } from "../messages.js";
import { ProjectCatalogController } from "./project-catalog-controller.js";
import { ProjectCreateForm } from "./project-create.js";
import { projectCreateMessages } from "./project-create-messages.js";
import { projectDetailMessages } from "./project-detail-messages.js";
import { ProjectDetailPanel } from "./project-detail.js";
import type { PageProps } from "./registry.js";

const t = desktopMessages.projectCatalog;

export function ProjectCatalogPage({ api, project, bootstrap, offlineDecision }: PageProps) {
  const controller = useMemo(() => new ProjectCatalogController(api.shared, project), [api, project]);
  useEffect(() => {
    void controller.start();
    return () => controller.dispose();
  }, [controller]);
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const current = useSyncExternalStore(project.subscribe, project.getState, project.getState);
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [clonedNotice, setClonedNotice] = useState<string | null>(null);
  // Sign-out removes the panel (and with it the controller).
  useEffect(() => {
    if (bootstrap.authState !== "SIGNED_IN") {
      setOpenId(null);
      setClonedNotice(null);
    }
  }, [bootstrap.authState]);
  const canCreate = bootstrap.enabledMethods.includes("shared.createProject");
  const { list, filters } = state;

  return (
    <section aria-labelledby="project-catalog-title">
      <h2 id="project-catalog-title">{t.title}</h2>
      {canCreate && !creating && (
        <button type="button" onClick={() => setCreating(true)}>
          {projectCreateMessages.open}
        </button>
      )}
      {canCreate && creating && (
        <ProjectCreateForm
          api={api}
          userId={bootstrap.userId}
          onCreated={() => void controller.reload()}
          onCancel={() => setCreating(false)}
        />
      )}
      <form role="search" onSubmit={(e) => e.preventDefault()}>
        <label>
          {t.search}
          <input
            type="search"
            value={q}
            aria-invalid={state.queryError !== null}
            onChange={(e) => {
              setQ(e.target.value);
              controller.setSearch(e.target.value);
            }}
          />
        </label>
        {state.queryError !== null && <p role="alert">{state.queryError}</p>}
        <label>
          {t.status}
          <input type="text" defaultValue={filters.status ?? ""} onChange={(e) => void controller.setFilter("status", e.target.value)} />
        </label>
        <label>
          {t.phase}
          <input type="text" defaultValue={filters.phase ?? ""} onChange={(e) => void controller.setFilter("phase", e.target.value)} />
        </label>
        <label>
          <input
            type="checkbox"
            checked={filters.memberOnly === true}
            onChange={(e) => void controller.setFilter("memberOnly", e.target.checked)}
          />
          {t.memberOnly}
        </label>
      </form>
      {state.errorMessage !== null && <p role="alert">{state.errorMessage}</p>}
      {isInvalidCursorError(list.error) && (
        <button type="button" onClick={() => void controller.reload()}>
          {t.reload}
        </button>
      )}
      {clonedNotice !== null && <p role="status">{clonedNotice}</p>}
      {list.notice !== null && <p role="status">{list.notice}</p>}
      <table>
        <thead>
          <tr>
            <th scope="col">{t.code}</th>
            <th scope="col">{t.name}</th>
            <th scope="col">{desktopMessages.projectCatalog.phase}</th>
            <th scope="col">{t.mode}</th>
            <th scope="col">{t.archived}</th>
            <th scope="col">{t.actions}</th>
          </tr>
        </thead>
        <tbody>
          {list.items.map((item) => (
            <tr key={item.id} aria-selected={current?.projectId === item.id}>
              <td>{item.code}</td>
              <td>{item.name}</td>
              <td>{item.phase ?? ""}</td>
              <td>{item.mode === "DESIGN" ? t.modeDesign : t.modeModelFromDesign}</td>
              <td>{item.archived ? t.archivedLabel : t.activeLabel}</td>
              <td>
                <button type="button" disabled={item.archived} onClick={() => controller.select(item)}>
                  {current?.projectId === item.id ? t.selected : t.select}
                </button>
                <button type="button" disabled={bootstrap.authState !== "SIGNED_IN"} onClick={() => setOpenId(item.id)}>
                  {t.details}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {bootstrap.authState === "SIGNED_IN" && openId !== null && (
        <ProjectDetailPanel
          key={openId}
          api={api}
          projectId={openId}
          selfUserId={bootstrap.userId}
          offlineDecision={offlineDecision}
          onClose={() => setOpenId(null)}
          onProjectUpdated={(updated) => {
            controller.patchItem(updated);
            if (project.getState()?.projectId === updated.id) {
              project.select({ projectId: updated.id, code: updated.code, name: updated.name, timezone: updated.timezone });
            }
          }}
          onProjectArchived={(updated) => {
            controller.patchItem(updated);
            if (project.getState()?.projectId === updated.id) project.clear();
          }}
          onProjectCloned={(created) => {
            setClonedNotice(projectDetailMessages.cloned(created.code));
            void controller.reload();
          }}
          onNotFound={() => {
            setOpenId(null);
            void controller.reload();
          }}
        />
      )}
      {!list.loading && list.error === null && list.items.length === 0 && state.queryError === null && <p>{t.empty}</p>}
      {list.loading && <p>{desktopMessages.loading}</p>}
      {list.nextCursor !== null && !list.capped && (
        <button type="button" disabled={list.loading} onClick={() => void controller.loadMore()}>
          {t.loadMore}
        </button>
      )}
    </section>
  );
}

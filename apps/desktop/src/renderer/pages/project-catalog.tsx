import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isInvalidCursorError } from "../keyset-list.js";
import { desktopMessages } from "../messages.js";
import { Icon } from "../ui/icons.js";
import { Badge, EmptyState, Notice, PageHeading, type Tone } from "../ui/components.js";
import "./project-catalog.css";
import { ProjectCatalogController } from "./project-catalog-controller.js";
import { ProjectCreateForm } from "./project-create.js";
import { projectCreateMessages } from "./project-create-messages.js";
import { ProjectDetailPanel } from "./project-detail.js";
import type { PageProps } from "./registry.js";

const t = desktopMessages.projectCatalog;

/** Project status → badge tone; anything else stays gray. */
const projectTone = (archived: boolean): Tone => (archived ? "gray" : "green");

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
  // Sign-out removes the panel (and with it the controller).
  useEffect(() => {
    if (bootstrap.authState !== "SIGNED_IN") setOpenId(null);
  }, [bootstrap.authState]);
  const canCreate = bootstrap.enabledMethods.includes("shared.createProject");
  const { list, filters } = state;

  return (
    <section aria-label={t.title} className="stack">
      <PageHeading
        eyebrow={t.eyebrow}
        title={t.title}
        lead={t.lead}
        actions={
          canCreate && !creating ? (
            <button type="button" className="button primary" onClick={() => setCreating(true)}>
              {projectCreateMessages.open}
            </button>
          ) : undefined
        }
      />
      {canCreate && creating && (
        <ProjectCreateForm
          api={api}
          userId={bootstrap.userId}
          onCreated={() => void controller.reload()}
          onCancel={() => setCreating(false)}
        />
      )}
      <div className="panel">
        <form role="search" className="project-filters" onSubmit={(e) => e.preventDefault()}>
          <div className="search">
            <Icon name="search" />
            <label className="project-search-label">
              <span className="sr">{t.search}</span>
              <input
                type="search"
                placeholder={t.search}
                value={q}
                aria-invalid={state.queryError !== null}
                onChange={(e) => {
                  setQ(e.target.value);
                  controller.setSearch(e.target.value);
                }}
              />
            </label>
          </div>
          <label className="project-filter-label">
            <span className="sr">{t.status}</span>
            <input
              type="text"
              className="filter"
              placeholder={t.status}
              defaultValue={filters.status ?? ""}
              onChange={(e) => void controller.setFilter("status", e.target.value)}
            />
          </label>
          <label className="project-filter-label">
            <span className="sr">{t.phase}</span>
            <input
              type="text"
              className="filter"
              placeholder={t.phase}
              defaultValue={filters.phase ?? ""}
              onChange={(e) => void controller.setFilter("phase", e.target.value)}
            />
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={filters.memberOnly === true}
              onChange={(e) => void controller.setFilter("memberOnly", e.target.checked)}
            />
            {t.memberOnly}
          </label>
        </form>
        {state.queryError !== null && <Notice tone="red">{state.queryError}</Notice>}
        {state.errorMessage !== null && <Notice tone="red">{state.errorMessage}</Notice>}
        {list.notice !== null && <Notice>{list.notice}</Notice>}
        {isInvalidCursorError(list.error) && (
          <div className="project-reload">
            <button type="button" className="button small" onClick={() => void controller.reload()}>
              {t.reload}
            </button>
          </div>
        )}
        {(
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">{t.code}</th>
                  <th scope="col">{t.name}</th>
                  <th scope="col">{t.phase}</th>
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
                    <td>
                      <Badge tone={projectTone(item.archived)}>{item.archived ? t.archivedLabel : t.activeLabel}</Badge>
                    </td>
                    <td>
                      <div className="button-row">
                        <button type="button" className="button small" disabled={item.archived} onClick={() => controller.select(item)}>
                          {current?.projectId === item.id ? t.selected : t.select}
                        </button>
                        <button
                          type="button"
                          className="button small"
                          disabled={bootstrap.authState !== "SIGNED_IN"}
                          onClick={() => setOpenId(item.id)}
                        >
                          {t.details}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!list.loading && list.error === null && list.items.length === 0 && state.queryError === null && (
          <EmptyState title={t.empty} />
        )}
        {list.loading && <p className="project-loading">{desktopMessages.loading}</p>}
        {list.nextCursor !== null && !list.capped && (
          <div className="table-bottom">
            <button type="button" className="button small" disabled={list.loading} onClick={() => void controller.loadMore()}>
              {t.loadMore}
            </button>
          </div>
        )}
      </div>
      {bootstrap.authState === "SIGNED_IN" && openId !== null && (
        <ProjectDetailPanel
          key={openId}
          api={api}
          projectId={openId}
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
          onNotFound={() => {
            setOpenId(null);
            void controller.reload();
          }}
        />
      )}
    </section>
  );
}

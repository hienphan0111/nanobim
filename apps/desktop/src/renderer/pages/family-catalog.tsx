import { Fragment, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { Badge, EmptyState, Notice, PageHeading, Panel, type Tone } from "../ui/components.js";
import { Icon } from "../ui/icons.js";
import { FamilyCatalogController } from "./family-catalog-controller.js";
import { familyCatalogMessages as t } from "./family-catalog-messages.js";
import type { PageProps } from "./registry.js";
import "./family-catalog.css";

const qaLabels = { PENDING: t.qaPending, APPROVED: t.qaApproved, REJECTED: t.qaRejected } as const;
const qaTones: Readonly<Record<string, Tone>> = { APPROVED: "green", PENDING: "amber", REJECTED: "red" };

export function FamilyCatalogPage({ api }: PageProps) {
  const controller = useMemo(() => new FamilyCatalogController(api.shared), [api]);
  useEffect(() => {
    void controller.start();
    return () => controller.dispose();
  }, [controller]);
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const { list } = state;

  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <>
      <PageHeading eyebrow={t.eyebrow} title={t.title} lead={t.lead} />
      <Panel label={t.title}>
        <form role="search" className="family-filters" onSubmit={(e) => e.preventDefault()}>
          <div className="search">
            <Icon name="search" />
            <label className="sr" htmlFor="family-search">
              {t.search}
            </label>
            <input
              id="family-search"
              type="search"
              value={q}
              aria-invalid={state.queryError !== null}
              onChange={(e) => {
                setQ(e.target.value);
                void controller.setSearch(e.target.value);
              }}
            />
          </div>
        </form>
        {state.queryError !== null && <Notice tone="red">{state.queryError}</Notice>}
        {state.errorMessage !== null && <Notice tone="red">{state.errorMessage}</Notice>}
        {state.needsReload && (
          <button type="button" className="button small" onClick={() => void controller.reload()}>
            {t.reload}
          </button>
        )}
        {list.notice !== null && <Notice>{list.notice}</Notice>}
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">{t.name}</th>
                <th scope="col">{t.category}</th>
                <th scope="col">{t.revitMajor}</th>
                <th scope="col">{t.qaState}</th>
                <th scope="col">{t.types}</th>
              </tr>
            </thead>
            <tbody>
              {list.items.map((item) => {
                const expanded = open.has(item.id);
                return (
                  <Fragment key={item.id}>
                    <tr>
                      <td>{item.name}</td>
                      <td>{item.category}</td>
                      <td>{item.revitMajor}</td>
                      <td>
                        <Badge tone={qaTones[item.qaState] ?? "gray"}>{qaLabels[item.qaState]}</Badge>
                      </td>
                      <td>
                        {item.types.length}{" "}
                        <button type="button" className="link-button" aria-expanded={expanded} onClick={() => toggle(item.id)}>
                          {expanded ? t.collapse : t.expand}
                        </button>
                      </td>
                    </tr>
                    {expanded && (
                      <tr>
                        <td colSpan={5}>
                          {item.types.length === 0 ? (
                            <p className="muted">{t.noTypes}</p>
                          ) : (
                            <ul aria-label={t.typesList} className="family-types">
                              {item.types.map((type) => (
                                <li key={type.id}>{type.name}</li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {!list.loading && list.error === null && list.items.length === 0 && state.queryError === null && (
          <EmptyState title={t.empty} />
        )}
        {list.loading && <p className="muted">{desktopMessages.loading}</p>}
      </Panel>
      {list.nextCursor !== null && !list.capped && (
        <div className="table-bottom">
          <button type="button" className="button small" disabled={list.loading} onClick={() => void controller.loadMore()}>
            {t.loadMore}
          </button>
        </div>
      )}
    </>
  );
}

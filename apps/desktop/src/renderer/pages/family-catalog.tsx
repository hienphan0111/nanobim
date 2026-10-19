import { Fragment, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { FamilyCatalogController } from "./family-catalog-controller.js";
import { familyCatalogMessages as t } from "./family-catalog-messages.js";
import type { PageProps } from "./registry.js";

const qaLabels = { PENDING: t.qaPending, APPROVED: t.qaApproved, REJECTED: t.qaRejected } as const;

export function FamilyCatalogPage({ api }: PageProps) {
  const controller = useMemo(() => new FamilyCatalogController(api.shared), [api]);
  useEffect(() => {
    void controller.reload();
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
    <section aria-labelledby="family-catalog-title">
      <h2 id="family-catalog-title">{t.title}</h2>
      <form role="search" onSubmit={(e) => e.preventDefault()}>
        <label>
          {t.search}
          <input
            type="search"
            value={q}
            aria-invalid={state.queryError !== null}
            onChange={(e) => {
              setQ(e.target.value);
              void controller.setSearch(e.target.value);
            }}
          />
        </label>
        {state.queryError !== null && <p role="alert">{state.queryError}</p>}
      </form>
      {state.errorMessage !== null && <p role="alert">{state.errorMessage}</p>}
      {state.needsReload && (
        <button type="button" onClick={() => void controller.reload()}>
          {t.reload}
        </button>
      )}
      {list.notice !== null && <p role="status">{list.notice}</p>}
      <table>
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
                  <td>{qaLabels[item.qaState]}</td>
                  <td>
                    {item.types.length}{" "}
                    <button type="button" aria-expanded={expanded} onClick={() => toggle(item.id)}>
                      {expanded ? t.collapse : t.expand}
                    </button>
                  </td>
                </tr>
                {expanded && (
                  <tr>
                    <td colSpan={5}>
                      {item.types.length === 0 ? (
                        <p>{t.noTypes}</p>
                      ) : (
                        <ul aria-label={t.typesList}>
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

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  OpenDocumentsController,
  type OpenDocumentRow,
  type OpenDocumentsApi,
  type OpenDocumentsDeps,
  type OpenDocumentsView,
} from "./open-documents-controller.js";
import { openDocumentsMessages as m } from "./open-documents-messages.js";

export interface OpenDocumentsSectionProps {
  api: OpenDocumentsApi;
  projectId: string;
  /** Test seam: overrides for the controller's clock / visibility / ids. */
  deps?: Partial<Omit<OpenDocumentsDeps, "api" | "projectId">>;
}

const defaultVisibility = {
  isVisible: () => document.visibilityState !== "hidden",
  subscribe(cb: () => void) {
    document.addEventListener("visibilitychange", cb);
    return () => document.removeEventListener("visibilitychange", cb);
  },
};

const defaultClock = {
  setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const EMPTY: OpenDocumentsView = { loading: true, error: null, rows: [] };
const subscribeNone = () => () => undefined;
const initialView = (): OpenDocumentsView => EMPTY;

export function OpenDocumentsSection({ api, projectId, deps }: OpenDocumentsSectionProps) {
  const [controller, setController] = useState<OpenDocumentsController | null>(null);
  const depsRef = useRef(deps);
  depsRef.current = deps;
  // Callers may rebuild the api object every render; key the controller on the functions.
  const { listOpenDocuments } = api.local;
  const { listModels, bindModel } = api.shared;
  useEffect(() => {
    const c = new OpenDocumentsController({
      api: { local: { listOpenDocuments }, shared: { listModels, bindModel } },
      projectId,
      clock: defaultClock,
      visibility: defaultVisibility,
      newIntentId: () => crypto.randomUUID(),
      ...depsRef.current,
    });
    setController(c);
    c.start();
    return () => {
      c.dispose();
      setController(null);
    };
  }, [listOpenDocuments, listModels, bindModel, projectId]);

  const view = useSyncExternalStore(
    controller?.subscribe ?? subscribeNone,
    controller?.getState ?? initialView,
    controller?.getState ?? initialView,
  );
  const announcement = useAnnouncement(view);

  let content: ReactNode;
  if (view.error !== null) {
    content = <p role="alert">{view.error}</p>;
  } else if (view.loading) {
    content = <p>{m.loading}</p>;
  } else if (view.rows.length === 0) {
    content = <p>{m.empty}</p>;
  } else {
    content = (
      <ul>
        {view.rows.map((row) => (
          <OpenDocumentItem key={row.rowId} row={row} onBind={() => void controller?.bind(row.rowId)} />
        ))}
      </ul>
    );
  }

  return (
    <section aria-labelledby="open-documents-title">
      <h3 id="open-documents-title">{m.title}</h3>
      <div role="status" aria-live="polite">
        {announcement}
      </div>
      {content}
    </section>
  );
}

function OpenDocumentItem({ row, onBind }: { row: OpenDocumentRow; onBind: () => void }) {
  const secondary = [m.revitYear(row.revitMajor), m.epoch(row.epoch), ...(row.active ? [m.active] : [])].join(" · ");
  return (
    <li>
      <strong>{row.displayName}</strong>
      <small> {secondary}</small>
      <div>
        {row.status === "BOUND" && <span>{m.bound}</span>}
        {row.status === "UNBOUND" && <span>{m.unbound}</span>}
        {row.status === "SESSION_ONLY" && <span>{m.sessionOnly}</span>}
        {row.status !== "BOUND" && (
          <button
            type="button"
            aria-label={m.bindLabel(row.displayName)}
            disabled={row.status === "SESSION_ONLY" || row.binding}
            onClick={onBind}
          >
            {row.binding ? m.binding : m.bindAction}
          </button>
        )}
        {row.bindError !== undefined && <p role="alert">{row.bindError}</p>}
      </div>
    </li>
  );
}

/** Text for the polite live region: loaded, bound, and row errors. */
function useAnnouncement(view: OpenDocumentsView): string {
  const [text, setText] = useState("");
  const prev = useRef<{ loaded: boolean; rows: ReadonlyMap<string, OpenDocumentRow> }>({ loaded: false, rows: new Map() });
  useEffect(() => {
    const before = prev.current;
    const rows = new Map(view.rows.map((r) => [r.rowId, r]));
    const settled = !view.loading;
    let next: string | null = null;
    if (view.error !== null) next = view.error;
    else if (settled && !before.loaded) next = m.announceLoaded(view.rows.length);
    else {
      // Row ids are positional. Compare counts of spoken bound titles so reordering does not
      // invent a bind, while two same-title documents can each produce an announcement.
      const boundTitles = new Map<string, number>();
      for (const r of before.rows.values()) {
        if (r.status === "BOUND") boundTitles.set(r.displayName, (boundTitles.get(r.displayName) ?? 0) + 1);
      }
      for (const r of view.rows) {
        const was = before.rows.get(r.rowId);
        if (r.bindError !== undefined && was?.bindError !== r.bindError) next = r.bindError;
        if (r.status === "BOUND") {
          const remaining = boundTitles.get(r.displayName) ?? 0;
          if (remaining === 0) next = m.announceBound(r.displayName);
          else boundTitles.set(r.displayName, remaining - 1);
        }
      }
    }
    prev.current = { loaded: view.error === null && (before.loaded || settled), rows };
    if (next !== null) setText(next);
  }, [view]);
  return text;
}

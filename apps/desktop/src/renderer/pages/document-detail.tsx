import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import { desktopMessages } from "../messages.js";
import { DocumentDetailController, type DocumentDetailApi, type DocumentDto } from "./document-detail-controller.js";
import { DocumentDownloadController, type DocumentDownloadApi } from "./document-download-controller.js";
import { documentDownloadMessages as dm } from "./document-download-messages.js";
import { DocumentRevisionAction } from "./document-revision.js";
import type { DocumentRevisionApi } from "./document-revision-controller.js";
import { documentDetailMessages as m } from "./document-detail-messages.js";
import { DocumentPagesController, type DocumentPagesApi } from "./document-pages-controller.js";
import { documentStateLabel, formatPageCount } from "./project-documents.js";

export function documentKindLabel(kind: string): string {
  return Object.hasOwn(m.kinds, kind) ? m.kinds[kind]! : `${kind} (${m.unknownKind})`;
}

export function DocumentDetailPanel({ api, projectId, documentId, canExport = false, canRevise = false, reloadToken = 0, offlineDecision, onRevised, onClose }: {
  api: DocumentDetailApi & DocumentDownloadApi & DocumentRevisionApi & DocumentPagesApi;
  projectId: string;
  documentId: string;
  /** True when the bootstrap enables assets.export. */
  canExport?: boolean;
  /** True when the bootstrap enables assets.upload: shows the new-revision action. */
  canRevise?: boolean;
  /** Called after a new revision was created and the detail reloaded (refreshes the list). */
  onRevised?: () => void;
  /** Bumping this re-queries the open document (explicit reload from the changed-documents banner). */
  reloadToken?: number;
  offlineDecision?: OfflineDecision;
  onClose: () => void;
}) {
  const [session, setSession] = useState<{ controller: DocumentDetailController; key: string } | null>(null);
  const key = `${projectId}/${documentId}`;
  useEffect(() => {
    const controller = new DocumentDetailController(api, projectId, documentId);
    setSession({ controller, key });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId, documentId, key]);
  const loadedToken = useRef(reloadToken);
  useEffect(() => {
    if (loadedToken.current === reloadToken) return;
    loadedToken.current = reloadToken;
    if (session !== null && session.key === key) void session.controller.load();
  }, [reloadToken, session, key]);
  if (session === null || session.key !== key) return <p>{desktopMessages.loading}</p>;
  return <DetailContent controller={session.controller} api={api} projectId={projectId} canExport={canExport} canRevise={canRevise} offlineDecision={offlineDecision} onRevised={onRevised} onClose={onClose} />;
}

function DetailContent({ controller, api, projectId, canExport, canRevise, offlineDecision, onRevised, onClose }: {
  controller: DocumentDetailController;
  api: DocumentDownloadApi & DocumentRevisionApi & DocumentPagesApi;
  projectId: string;
  canExport: boolean;
  canRevise: boolean;
  onRevised?: (() => void) | undefined;
  offlineDecision?: OfflineDecision;
  onClose: () => void;
}) {
  const { status, document, etag, error } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  return (
    <aside aria-label={m.title}>
      <h3>{m.title}</h3>
      <button type="button" onClick={onClose}>{m.close}</button>
      {status === "loading" && <p>{desktopMessages.loading}</p>}
      {status === "error" && (
        <>
          <p role="alert">{m.loadFailed} ({error})</p>
          <button type="button" onClick={() => void controller.load()}>{m.reload}</button>
        </>
      )}
      {status === "ready" && document !== null && (
        <>
          <DocumentFields document={document} />
          <DocumentPages api={api} projectId={projectId} document={document} />
          {canExport && <DocumentDownload key={document.sourceRevisionId} api={api} projectId={projectId} document={document} offlineDecision={offlineDecision} />}
        </>
      )}
      {canRevise && (
        <DocumentRevisionAction
          api={api}
          detail={controller}
          projectId={projectId}
          hasEtag={status === "ready" && etag !== null}
          onRevised={onRevised ?? (() => undefined)}
          offlineDecision={offlineDecision}
        />
      )}
    </aside>
  );
}

export function DocumentFields({ document }: { document: DocumentDto }) {
  return (
    <dl>
      <dt>{m.colCode}</dt>
      <dd>{document.code}</dd>
      <dt>{m.colName}</dt>
      <dd>{document.name}</dd>
      <dt>{m.colKind}</dt>
      <dd>{documentKindLabel(document.kind)}</dd>
      <dt>{m.colState}</dt>
      <dd>{documentStateLabel(document.state)}</dd>
      <dt>{m.colRevision}</dt>
      <dd>{String(document.revision)}</dd>
      <dt>{m.colPageCount}</dt>
      <dd>{formatPageCount(document.pageCount)}</dd>
      <dt>{m.colCalcRun}</dt>
      <dd>{document.calcRunId ?? m.noValue}</dd>
    </dl>
  );
}

export function DocumentDownload({ api, projectId, document, offlineDecision }: { api: DocumentDownloadApi; projectId: string; document: DocumentDto; offlineDecision?: OfflineDecision }) {
  const { blocked, canSubmit } = useActionGate(offlineDecision, "DOWNLOAD_NEW_BYTES");
  const [controller, setController] = useState<DocumentDownloadController | null>(null);
  useEffect(() => {
    const next = new DocumentDownloadController(api, projectId, document.sourceRevisionId, canSubmit);
    setController(next);
    return () => next.dispose();
  }, [api, projectId, document.sourceRevisionId, canSubmit]);
  if (controller === null) return null;
  return <DownloadControls controller={controller} state={document.state} blocked={blocked} />;
}

export function DownloadControls({ controller, state, blocked = false }: { controller: DocumentDownloadController; state: string; blocked?: boolean }) {
  const { status, error } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const ready = state === "READY";
  return (
    <div>
      <button type="button" disabled={!ready || status === "saving" || blocked} onClick={() => void controller.download()}>
        {dm.action}
      </button>
      {!ready && <p>{dm.notReady}</p>}
      {blocked && <p role="status">{dm.offline}</p>}
      {status === "saving" && <p role="status">{dm.saving}</p>}
      {status === "saved" && <p role="status">{dm.saved}</p>}
      {status === "cancelled" && <p role="status">{dm.cancelled}</p>}
      {status === "inProgress" && <p role="status">{dm.inProgress}</p>}
      {status === "error" && <p role="alert">{dm.failed} ({error})</p>}
    </div>
  );
}

export function DocumentPages({ api, projectId, document }: { api: DocumentPagesApi; projectId: string; document: DocumentDto }) {
  const [controller, setController] = useState<DocumentPagesController | null>(null);
  const { id, currentRevisionId, state } = document;
  useEffect(() => {
    const next = new DocumentPagesController(api, projectId, id, currentRevisionId, state);
    setController(next);
    void next.load();
    return () => next.dispose();
  }, [api, projectId, id, currentRevisionId, state]);
  if (controller === null) return null;
  return <PagesSection controller={controller} />;
}

function pageStateLabel(state: string): string {
  return Object.hasOwn(m.pages.states, state) ? m.pages.states[state]! : state;
}

function PagesSection({ controller }: { controller: DocumentPagesController }) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const pm = m.pages;
  const message =
    s.status === "not-ready" ? pm.notReady
    : s.status === "not-found" ? pm.notFound
    : s.status === "empty" ? pm.empty
    : s.status === "retryable-error" ? pm.retryable
    : s.status === "loading" ? desktopMessages.loading
    : null;
  return (
    <section aria-label={pm.title}>
      <h4>{pm.title}</h4>
      <div role="status" aria-live="polite">{message}</div>
      {s.status === "retryable-error" && <button type="button" onClick={() => void controller.reload()}>{pm.reload}</button>}
      {s.status === "ready" && (
        <>
          <table>
            <caption>{pm.caption}</caption>
            <thead>
              <tr>
                <th scope="col">{pm.colIndex}</th>
                <th scope="col">{pm.colSize}</th>
                <th scope="col">{pm.colRotation}</th>
                <th scope="col">{pm.colState}</th>
              </tr>
            </thead>
            <tbody>
              {s.pages.slice(0, s.visible).map((p) => (
                <tr key={p.pageIndex}>
                  <td>{p.pageIndex}</td>
                  <td>{`${p.width.toLocaleString("vi-VN")} × ${p.height.toLocaleString("vi-VN")} ${pm.unit}`}</td>
                  <td>{`${p.rotation}°`}</td>
                  <td>{pageStateLabel(p.state)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {s.total > s.visible && (
            <>
              <p>{pm.shown(s.visible, s.total)}</p>
              <button type="button" onClick={() => controller.showMore()}>{pm.showMore}</button>
            </>
          )}
        </>
      )}
    </section>
  );
}

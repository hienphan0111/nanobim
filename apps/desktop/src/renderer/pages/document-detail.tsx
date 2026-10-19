import { useEffect, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { DocumentDetailController, type DocumentDetailApi } from "./document-detail-controller.js";
import { documentDetailMessages as m } from "./document-detail-messages.js";
import { documentStateLabel, formatPageCount } from "./project-documents.js";

export function documentKindLabel(kind: string): string {
  return Object.hasOwn(m.kinds, kind) ? m.kinds[kind]! : `${kind} (${m.unknownKind})`;
}

export function DocumentDetailPanel({ api, projectId, documentId, onClose }: {
  api: DocumentDetailApi;
  projectId: string;
  documentId: string;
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
  if (session === null || session.key !== key) return <p>{desktopMessages.loading}</p>;
  return <DetailContent controller={session.controller} onClose={onClose} />;
}

function DetailContent({ controller, onClose }: { controller: DocumentDetailController; onClose: () => void }) {
  const { status, document, error } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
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
      {status === "ready" && document !== null && <DocumentFields document={document} />}
    </aside>
  );
}

export function DocumentFields({ document }: { document: NonNullable<ReturnType<DocumentDetailController["getState"]>["document"]> }) {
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

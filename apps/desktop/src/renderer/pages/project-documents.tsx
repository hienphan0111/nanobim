import { useEffect, useState, useSyncExternalStore } from "react";
import { Icon } from "../ui/icons.js";
import { desktopMessages } from "../messages.js";
import type { PageProps } from "./registry.js";
import {
  ProjectDocumentsController,
  type DocumentItem,
  type ProjectDocumentsApi,
} from "./project-documents-controller.js";
import { ProjectModelsView } from "./project-models.js";
import type { ProjectModelsApi } from "./project-models-controller.js";
import { ProjectReferencesView } from "./project-references.js";
import type { ProjectReferencesApi } from "./project-references-controller.js";
import type { OfflineDecision } from "../network-status.js";
import { DocumentDetailPanel } from "./document-detail.js";
import type { DocumentDetailApi } from "./document-detail-controller.js";
import type { DocumentDownloadApi } from "./document-download-controller.js";
import { ProjectEventsController } from "../project-events.js";
import { UploadDocumentAction } from "./project-documents-upload.js";
import type { DocumentUploadApi } from "./document-upload-controller.js";
import type { DocumentRevisionApi } from "./document-revision-controller.js";
import type { DocumentPagesApi } from "./document-pages-controller.js";
import { Badge, EmptyState, Notice, PageHeading, Panel, type Tone } from "../ui/components.js";
import "./project-documents.css";
import { projectDocumentsMessages as m } from "./project-documents-messages.js";
import { RevitConnectionSection, RevitConnectionSignedOut } from "./revit-connection.js";
import type { RevitConnectionApi } from "./revit-connection-controller.js";
import type { OpenDocumentsApi } from "./open-documents-controller.js";

const LIVE_EVENT_TYPES = ["source.ready", "source.revoked"] as const;

/** Label text (never colour alone); unknown future states render raw with a neutral label. */
export function documentStateLabel(state: string): string {
  return Object.hasOwn(m.states, state) ? m.states[state]! : `${state} (${m.unknownState})`;
}

const STATE_TONES: Readonly<Record<string, Tone>> = {
  READY: "green",
  APPROVED: "green",
  PROCESSING: "blue",
  SCANNING: "blue",
  PENDING: "amber",
  REJECTED: "red",
  FAILED: "red",
};

/** Badge tone for a document/revision state; unknown codes are neutral gray. */
export function documentStateTone(state: string): Tone {
  return Object.hasOwn(STATE_TONES, state) ? STATE_TONES[state]! : "gray";
}

/** Unknown page count is "—"; a real 0 stays "0". */
export function formatPageCount(pageCount: number | undefined | null): string {
  return pageCount === undefined || pageCount === null ? m.noValue : String(pageCount);
}

export function ProjectDocumentsPage({ api, events, project, bootstrap, offlineDecision, refreshBootstrap }: {
  api: ProjectDocumentsApi & ProjectModelsApi & ProjectReferencesApi & DocumentDetailApi & DocumentDownloadApi & DocumentUploadApi & DocumentRevisionApi & DocumentPagesApi & { local?: Partial<RevitConnectionApi> & Partial<OpenDocumentsApi["local"]>; shared: Partial<OpenDocumentsApi["shared"]> };
  events: PageProps["events"];
  project: PageProps["project"];
  bootstrap?: Pick<PageProps["bootstrap"], "enabledMethods"> & Partial<Pick<PageProps["bootstrap"], "agentState" | "agentBuildHash">> & { userId?: string | null };
  offlineDecision?: OfflineDecision;
  refreshBootstrap?: PageProps["refreshBootstrap"];
}) {
  const current = useSyncExternalStore(project.subscribe, project.getState, project.getState);
  if (current === null) {
    return (
      <>
        <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
        <EmptyState title={m.selectProjectHint}>
          <a className="button primary" href="#/project-management">{m.selectProject}</a>
        </EmptyState>
      </>
    );
  }
  const localHandshake = api.local?.localHandshake;
  const localContext = api.local?.localContext;
  const localEnabled =
    bootstrap !== undefined &&
    bootstrap.enabledMethods.includes("local.localHandshake") &&
    bootstrap.enabledMethods.includes("local.localContext") &&
    localHandshake !== undefined &&
    localContext !== undefined;
  const listOpenDocuments = api.local?.listOpenDocuments;
  const bindModel = api.shared.bindModel;
  const openDocumentsApi: OpenDocumentsApi | undefined =
    bootstrap?.enabledMethods.includes("local.listOpenDocuments") === true &&
    listOpenDocuments !== undefined &&
    bindModel !== undefined
      ? { local: { listOpenDocuments }, shared: { listModels: api.shared.listModels, bindModel } }
      : undefined;
  return (
    <div className="project-documents-page">
      <PageHeading eyebrow={m.eyebrow} title={current.name} lead={m.lead} />
      <Panel>
      {localEnabled ? (
        // Not keyed by projectId: project changes go through controller.update so the generation token applies.
        <RevitConnectionSection
          api={{ localHandshake, localContext }}
          bootstrap={{ agentState: bootstrap.agentState ?? "OFFLINE", agentBuildHash: bootstrap.agentBuildHash ?? null }}
          projectId={current.projectId}
          timezone={current.timezone}
          refreshBootstrap={refreshBootstrap}
        />
      ) : (
        <RevitConnectionSignedOut />
      )}
      </Panel>
      <ProjectDocumentsView key={current.projectId} api={api} openDocumentsApi={openDocumentsApi} events={events} projectId={current.projectId} canExport={bootstrap?.enabledMethods.includes("assets.export") ?? false} canUpload={bootstrap?.enabledMethods.includes("assets.upload") ?? false} userId={bootstrap?.userId ?? null} offlineDecision={offlineDecision} />
    </div>
  );
}

export function ProjectDocumentsView({ api, openDocumentsApi, events, projectId, canExport = false, canUpload = false, userId = null, offlineDecision }: { api: ProjectDocumentsApi & ProjectModelsApi & ProjectReferencesApi & DocumentDetailApi & DocumentDownloadApi & DocumentUploadApi & DocumentRevisionApi & DocumentPagesApi; openDocumentsApi?: OpenDocumentsApi; events: PageProps["events"]; projectId: string; canExport?: boolean; canUpload?: boolean; userId?: string | null; offlineDecision?: OfflineDecision }) {
  const [session, setSession] = useState<{
    api: ProjectDocumentsApi;
    projectId: string;
    controller: ProjectDocumentsController;
  } | null>(null);
  useEffect(() => {
    const controller = new ProjectDocumentsController(api, projectId);
    setSession({ api, projectId, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId]);
  const [live, setLive] = useState<ProjectEventsController | null>(null);
  useEffect(() => {
    const next = new ProjectEventsController(events, projectId, LIVE_EVENT_TYPES);
    setLive(next);
    return () => next.dispose();
  }, [events, projectId]);
  if (session === null || session.api !== api || session.projectId !== projectId) {
    return <p>{desktopMessages.loading}</p>;
  }
  return (
    <>
      <Panel>
        <ProjectModelsView api={api} projectId={projectId} openDocumentsApi={openDocumentsApi} />
      </Panel>
      <ProjectDocumentsContent controller={session.controller} live={live} api={api} events={events} projectId={projectId} canExport={canExport} canUpload={canUpload} userId={userId} offlineDecision={offlineDecision} />
      <Panel>
        <ProjectReferencesView api={api} projectId={projectId} userId={userId} />
      </Panel>
    </>
  );
}

function ProjectDocumentsContent({ controller, live, api, events, projectId, canExport, canUpload, userId, offlineDecision }: {
  controller: ProjectDocumentsController;
  live: ProjectEventsController | null;
  api: DocumentDetailApi & DocumentDownloadApi & DocumentUploadApi & DocumentRevisionApi & DocumentPagesApi;
  events: PageProps["events"];
  projectId: string;
  canExport: boolean;
  canUpload: boolean;
  userId: string | null;
  offlineDecision?: OfflineDecision;
}) {
  const { list, searchTooLong } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [q, setQ] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailReloads, setDetailReloads] = useState(0);
  return (
    <Panel title={m.title}>
      {live !== null && (
        <DocumentsChangedBanner
          live={live}
          onReload={async () => {
            setDetailReloads((n) => n + 1);
            await controller.reload();
          }}
        />
      )}
      {canUpload && (
        <UploadDocumentAction
          api={api}
          events={events}
          projectId={projectId}
          userId={userId}
          onCreated={() => void controller.reload()}
          offlineDecision={offlineDecision}
        />
      )}
      <form
        className="documents-search"
        onSubmit={(e) => {
          e.preventDefault();
          void controller.setSearch(q);
        }}
      >
        <div className="search">
          <Icon name="search" />
          <input type="search" aria-label={m.search} value={q} onChange={(e) => setQ(e.target.value)} />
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
            <DocumentTable items={list.items} onOpen={setSelectedId} />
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
      {selectedId !== null && (
        <DocumentDetailPanel
          key={selectedId}
          api={api}
          projectId={projectId}
          documentId={selectedId}
          canExport={canExport}
          canRevise={canUpload}
          onRevised={() => void controller.reload()}
          offlineDecision={offlineDecision}
          reloadToken={detailReloads}
          onClose={() => setSelectedId(null)}
        />
      )}
    </Panel>
  );
}

function DocumentsChangedBanner({ live, onReload }: { live: ProjectEventsController; onReload: () => Promise<void> }) {
  const { pending } = useSyncExternalStore(live.subscribe, live.getState, live.getState);
  if (!pending) return null;
  return (
    <Notice tone="blue">
      {m.documentsChanged}{" "}
      <button
        type="button"
        className="button small"
        onClick={() => {
          void onReload().then(() => live.acknowledge());
        }}
      >
        {m.reload}
      </button>
    </Notice>
  );
}

export function DocumentTable({ items, onOpen }: { items: readonly DocumentItem[]; onOpen?: (documentId: string) => void }) {
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th scope="col">{m.colCode}</th>
          <th scope="col">{m.colName}</th>
          <th scope="col">{m.colKind}</th>
          <th scope="col">{m.colPageCount}</th>
          <th scope="col">{m.colRevision}</th>
          <th scope="col">{m.colState}</th>
          {onOpen && <th scope="col">{m.colActions}</th>}
        </tr>
      </thead>
      <tbody>
        {items.map((d) => (
          <tr key={d.id}>
            <td>{d.code}</td>
            <td>{d.name}</td>
            <td>{d.kind}</td>
            <td>{formatPageCount(d.pageCount)}</td>
            <td>{d.revision}</td>
            <td><Badge tone={documentStateTone(d.state)}>{documentStateLabel(d.state)}</Badge></td>
            {onOpen && (
              <td>
                <button type="button" className="button small" aria-label={`${m.open} ${d.code}`} onClick={() => onOpen(d.id)}>{m.open}</button>
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

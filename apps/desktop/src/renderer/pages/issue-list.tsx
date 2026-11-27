import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { IssueView } from "@mach-bim/issue-core";
import { ProjectEventsController } from "../project-events.js";
import { isInvalidCursorError } from "../keyset-list.js";
import type { OfflineDecision } from "../network-status.js";
import { desktopMessages } from "../messages.js";
import type { PageProps } from "./registry.js";
import { IssueDetailPanel } from "./issue-detail.js";
import { RevitConnectionSection } from "./revit-connection.js";
import type { RevitConnectionApi, RevitContext } from "./revit-connection-controller.js";
import type { ServerFocusApi } from "./focus-controller.js";
import type { IssueImageApi } from "./issue-image-controller.js";
import { pendingIssueOpen } from "./pending-issue-open.js";
import { IssueCreateForm } from "./issue-create.js";
import type { IssueCreateApi } from "./issue-create-controller.js";
import { issueCreateMessages } from "./issue-create-messages.js";
import type { IssueDetailApi } from "./issue-detail-controller.js";
import type { IssueTransitionApi } from "./issue-transition-controller.js";
import type { IssueCommentApi } from "./issue-comment-controller.js";
import {
  fieldErrorMessage,
  IssueListController,
  type IssueListApi,
  type IssueItem,
} from "./issue-list-controller.js";

const m = desktopMessages.issueList;

const LIVE_EVENT_TYPES = ["issue.created", "issue.assigned", "issue.transitioned"] as const;

/** The list page also opens the detail panel, so it needs both reads. */
export type IssueListPageApi = IssueListApi & IssueDetailApi & IssueCreateApi & IssueTransitionApi & IssueCommentApi & IssueImageApi & {
  local?: Partial<RevitConnectionApi>;
  desktop?: Partial<ServerFocusApi>;
};

export const ISSUE_STATUSES = ["OPEN", "TRIAGED", "IN_PROGRESS", "RESOLVED_PENDING_CHECK", "CLOSED", "REOPENED"] as const;
export const ISSUE_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;

const STATUS_ICONS: Readonly<Record<string, string>> = {
  OPEN: "○",
  TRIAGED: "◇",
  IN_PROGRESS: "◐",
  RESOLVED_PENDING_CHECK: "◑",
  CLOSED: "●",
  REOPENED: "↺",
};

/** Icon shown next to the status label; "?" for unknown server codes. */
export function statusIcon(status: string): string {
  return STATUS_ICONS[status] ?? "?";
}

/** Label text (never colour alone); unknown server codes render raw with a neutral label. */
export function statusLabel(status: string): string {
  return Object.hasOwn(m.statuses, status) ? m.statuses[status]! : `${status} (${m.unknownStatus})`;
}

/** Date in the project's timezone (dd/mm/yyyy), never the OS zone. */
export function formatCreatedAt(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("vi-VN", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(date);
  } catch {
    return iso;
  }
}

export function IssueListPage({ api, events, bootstrap, project, offlineDecision, refreshBootstrap }: {
  api: IssueListPageApi;
  events: PageProps["events"];
  bootstrap: Pick<PageProps["bootstrap"], "userId"> &
    Partial<Pick<PageProps["bootstrap"], "enabledMethods" | "agentState" | "agentBuildHash">>;
  project: PageProps["project"];
  offlineDecision?: OfflineDecision;
  refreshBootstrap?: PageProps["refreshBootstrap"];
}) {
  const [contexts, setContexts] = useState<RevitContext[]>([]);
  const current = useSyncExternalStore(project.subscribe, project.getState, project.getState);
  const enabled = bootstrap.enabledMethods ?? [];
  const localHandshake = api.local?.localHandshake;
  const localContext = api.local?.localContext;
  const localEnabled =
    enabled.includes("local.localHandshake") &&
    enabled.includes("local.localContext") &&
    localHandshake !== undefined &&
    localContext !== undefined;
  const projectId = current?.projectId;
  // Disposing the connection does not emit []; discard its contexts before a replacement can be used.
  useLayoutEffect(() => {
    setContexts([]);
  }, [projectId, localEnabled, localHandshake, localContext]);
  if (current === null) {
    return (
      <section>
        <h2>{m.title}</h2>
        <p>{m.selectProjectHint}</p>
        <a href="#/project-management">{m.selectProject}</a>
      </section>
    );
  }
  const focusServerViewpoint = api.desktop?.focusServerViewpoint;
  const focusApi: ServerFocusApi | undefined =
    localEnabled && enabled.includes("desktop.focusServerViewpoint") && focusServerViewpoint !== undefined
      ? { focusServerViewpoint }
      : undefined;
  return (
    <>
      {localEnabled && (
        <RevitConnectionSection
          api={{ localHandshake, localContext }}
          bootstrap={{ agentState: bootstrap.agentState ?? "OFFLINE", agentBuildHash: bootstrap.agentBuildHash ?? null }}
          projectId={current.projectId}
          timezone={current.timezone}
          refreshBootstrap={refreshBootstrap}
          onContexts={setContexts}
        />
      )}
      <IssueListView
        key={current.projectId}
        api={api}
        events={events}
        userId={bootstrap.userId}
        projectId={current.projectId}
        timezone={current.timezone}
        offlineDecision={offlineDecision}
        focusApi={focusApi}
        contexts={localEnabled ? contexts : []}
      />
    </>
  );
}

export function IssueListView({
  api,
  events,
  userId,
  projectId,
  timezone,
  offlineDecision,
  focusApi,
  contexts,
}: {
  api: IssueListPageApi;
  events: PageProps["events"];
  userId: string | null;
  projectId: string;
  timezone: string;
  offlineDecision?: OfflineDecision;
  focusApi?: ServerFocusApi;
  contexts?: readonly RevitContext[];
}) {
  const [session, setSession] = useState<{
    api: IssueListPageApi;
    projectId: string;
    userId: string | null;
    controller: IssueListController;
  } | null>(null);
  useEffect(() => {
    // Each effect setup owns its controller, including Strict Mode's effect replay.
    const controller = new IssueListController(api, projectId, userId);
    setSession({ api, projectId, userId, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId, userId]);
  if (session === null || session.api !== api || session.projectId !== projectId || session.userId !== userId) {
    return <p>{desktopMessages.loading}</p>;
  }
  return (
    <IssueListContent
      api={api}
      controller={session.controller}
      events={events}
      timezone={timezone}
      projectId={projectId}
      userId={userId}
      offlineDecision={offlineDecision}
      focusApi={focusApi}
      contexts={contexts}
    />
  );
}

function IssueListContent({
  api,
  controller,
  events,
  timezone,
  projectId,
  userId,
  offlineDecision,
  focusApi,
  contexts,
}: {
  api: IssueListPageApi;
  controller: IssueListController;
  events: PageProps["events"];
  timezone: string;
  projectId: string;
  userId: string | null;
  offlineDecision?: OfflineDecision;
  focusApi?: ServerFocusApi;
  contexts?: readonly RevitContext[];
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [live, setLive] = useState<ProjectEventsController | null>(null);
  useEffect(() => {
    const next = new ProjectEventsController(events, projectId, LIVE_EVENT_TYPES);
    setLive(next);
    return () => next.dispose();
  }, [events, projectId]);
  const [q, setQ] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => {
    // One-shot hand-off from "create issue from capture"; a null take never overrides the user's choice.
    const id = pendingIssueOpen.take();
    if (id !== null) setOpenId(id);
  }, []);
  const [creating, setCreating] = useState(false);
  const { list, filters, view, fieldError } = state;

  const tab = (id: IssueView, label: string, enabled: boolean) => (
    <button
      key={id}
      type="button"
      role="tab"
      aria-selected={view === id}
      disabled={!enabled}
      title={!enabled && id !== "MINE" ? m.notSupported : undefined}
      onClick={() => void controller.setView(id)}
    >
      {label}
    </button>
  );

  return (
    <section>
      <h2>{m.title}</h2>
      <button type="button" disabled={creating} onClick={() => setCreating(true)}>
        {issueCreateMessages.open}
      </button>
      {creating && (
        <IssueCreateForm
          api={api}
          projectId={projectId}
          userId={userId}
          onCreated={() => {
            setCreating(false);
            void controller.reload();
          }}
          onCancel={() => setCreating(false)}
          offlineDecision={offlineDecision}
        />
      )}
      {live !== null && (
        <IssueChangedBanner
          live={live}
          onReload={async () => {
            await controller.reload();
            live.acknowledge();
          }}
        />
      )}
      <div role="tablist" aria-label={m.views}>
        {tab("ALL", m.viewAll, true)}
        {tab("MINE", m.viewMine, controller.canSelect("MINE"))}
        {tab("CREATED", m.viewCreated, false)}
        {tab("AWAITING_MY_REVIEW", m.viewAwaitingReview, false)}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void controller.setFilters({ q });
        }}
      >
        <label>
          {m.filterStatus}
          <select
            value={filters.status ?? ""}
            onChange={(e) => void controller.setFilters({ status: e.target.value || undefined })}
          >
            <option value="">{m.anyOption}</option>
            {ISSUE_STATUSES.map((s) => (
              <option key={s} value={s}>{statusLabel(s)}</option>
            ))}
          </select>
        </label>
        <label>
          {m.filterSeverity}
          <select
            value={filters.severity ?? ""}
            onChange={(e) =>
              void controller.setFilters({ severity: (e.target.value || undefined) as typeof filters.severity })
            }
          >
            <option value="">{m.anyOption}</option>
            {ISSUE_SEVERITIES.map((s) => (
              <option key={s} value={s}>{m.severities[s]}</option>
            ))}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={filters.overdue === true}
            onChange={(e) => void controller.setFilters({ overdue: e.target.checked })}
          />
          {m.overdue}
        </label>
        <label>
          {m.search}
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <button type="submit">{m.searchAction}</button>
        {fieldError !== null && <p role="alert">{fieldErrorMessage(fieldError)}</p>}
      </form>
      {list.error !== null && <p role="alert">{m.loadFailed} ({list.error})</p>}
      {isInvalidCursorError(list.error) && (
        <button type="button" onClick={() => void controller.reload()}>
          {m.reload}
        </button>
      )}
      {fieldError === null && (
        <>
          <IssueTable items={list.items} timezone={timezone} onOpen={setOpenId} />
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
      {openId !== null && (
        <IssueDetailPanel
          api={api}
          projectId={projectId}
          issueId={openId}
          timezone={timezone}
          offlineDecision={offlineDecision}
          focusApi={focusApi}
          contexts={contexts}
          onClose={() => setOpenId(null)}
        />
      )}
    </section>
  );
}

function IssueChangedBanner({ live, onReload }: { live: ProjectEventsController; onReload: () => Promise<void> }) {
  const { pending } = useSyncExternalStore(live.subscribe, live.getState, live.getState);
  if (!pending) return null;
  return (
    <p role="status">
      {m.eventsChanged}{" "}
      <button type="button" onClick={() => void onReload()}>
        {m.reload}
      </button>
    </p>
  );
}

export function IssueTable({
  items,
  timezone,
  onOpen,
}: {
  items: readonly IssueItem[];
  timezone: string;
  onOpen?: (issueId: string) => void;
}) {
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">{m.colTitle}</th>
          <th scope="col">{m.colStatus}</th>
          <th scope="col">{m.colAssignee}</th>
          <th scope="col">{m.colSource}</th>
          <th scope="col">{m.colCreatedAt}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((i) => (
          <tr key={i.id}>
            <td>
              {onOpen === undefined ? (
                i.title
              ) : (
                <button type="button" onClick={() => onOpen(i.id)}>{i.title}</button>
              )}
            </td>
            <td>
              <span aria-hidden="true">{statusIcon(i.status)} </span>
              {statusLabel(i.status)}
            </td>
            <td>{i.assigneeId}</td>
            <td>{i.source.kind}</td>
            <td>{formatCreatedAt(i.createdAt, timezone)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

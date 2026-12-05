import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { isOverdue, type IssueView } from "@mach-bim/issue-core";
import { ProjectEventsController } from "../project-events.js";
import { isInvalidCursorError } from "../keyset-list.js";
import type { OfflineDecision } from "../network-status.js";
import "./issue-list.css";
import { Icon } from "../ui/icons.js";
import { Badge, EmptyState, MetricCard, Notice, PageHeading, PersonName, type Tone } from "../ui/components.js";
import { desktopMessages } from "../messages.js";
import type { PageProps } from "./registry.js";
import type { IssueEvidenceApi } from "./issue-evidence-attach.js";
import { IssueBoard } from "./issue-board.js";
import { IssueDetailPanel } from "./issue-detail.js";
import { RevitConnectionSection } from "./revit-connection.js";
import type { RevitConnectionApi, RevitContext } from "./revit-connection-controller.js";
import type { ServerFocusApi } from "./focus-controller.js";
import type { IssueImageApi } from "./issue-image-controller.js";
import type { IssueEvidenceApi as IssueEvidenceImageApi, IssueTimelineApi } from "./issue-timeline-controller.js";
import type { IssueFindingStatusApi } from "./issue-finding-status-controller.js";
import { pendingIssueOpen } from "./pending-issue-open.js";
import { IssueCreateForm } from "./issue-create.js";
import type { IssueCreateApi } from "./issue-create-controller.js";
import { issueCreateMessages } from "./issue-create-messages.js";
import type { IssueDetailApi } from "./issue-detail-controller.js";
import type { IssueTransitionApi } from "./issue-transition-controller.js";
import type { IssueCommentApi } from "./issue-comment-controller.js";
import type { IssueEditApi } from "./issue-edit-controller.js";
import { EMPTY_DIRECTORY, MemberDirectory, type MemberDirectoryApi } from "./member-directory.js";
import {
  fieldErrorMessage,
  IssueListController,
  type IssueListApi,
  type IssueItem,
  type IssueCard,
} from "./issue-list-controller.js";

const m = desktopMessages.issueList;

const LIVE_EVENT_TYPES = ["issue.created", "issue.assigned", "issue.transitioned"] as const;

/** The list page also opens the detail panel, so it needs both reads. */
export type IssueListPageApi = IssueListApi & IssueDetailApi & IssueCreateApi & IssueTransitionApi & IssueCommentApi & IssueEditApi & IssueImageApi & IssueFindingStatusApi & IssueTimelineApi & IssueEvidenceImageApi & {
  shared: MemberDirectoryApi["shared"] & Partial<IssueEvidenceApi["shared"]>;
  assets?: Partial<IssueEvidenceApi["assets"]>;
  local?: Partial<RevitConnectionApi>;
  desktop?: Partial<ServerFocusApi>;
};

export const ISSUE_STATUSES = ["OPEN", "TRIAGED", "IN_PROGRESS", "RESOLVED_PENDING_CHECK", "CLOSED", "REOPENED"] as const;
export const ISSUE_SOURCES = ["MODEL", "DOCUMENT", "GENERAL"] as const;
export const ISSUE_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;

const STATUS_ICONS: Readonly<Record<string, string>> = {
  OPEN: "○",
  TRIAGED: "◇",
  IN_PROGRESS: "◐",
  RESOLVED_PENDING_CHECK: "◑",
  CLOSED: "●",
  REOPENED: "↺",
};

const STATUS_TONES: Readonly<Record<string, Tone>> = {
  CLOSED: "green",
  IN_PROGRESS: "blue",
  TRIAGED: "blue",
  OPEN: "amber",
  REOPENED: "amber",
  RESOLVED_PENDING_CHECK: "amber",
};

/** Badge tone for a status; unknown server codes are gray. */
export function statusTone(status: string): Tone {
  return Object.hasOwn(STATUS_TONES, status) ? STATUS_TONES[status]! : "gray";
}

/** Icon shown next to the status label; "?" for unknown server codes. */
export function statusIcon(status: string): string {
  return STATUS_ICONS[status] ?? "?";
}

/** Label text (never colour alone); unknown server codes render raw with a neutral label. */
export function statusLabel(status: string): string {
  return Object.hasOwn(m.statuses, status) ? m.statuses[status]! : `${status} (${m.unknownStatus})`;
}

/** Source label (Mô hình / Hồ sơ / Chung); unknown kinds render raw. */
export function sourceLabel(kind: string): string {
  return Object.hasOwn(m.sources, kind) ? m.sources[kind]! : kind;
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

export const SEVERITY_TONES: Readonly<Record<string, Tone>> = { LOW: "gray", MEDIUM: "blue", HIGH: "amber", CRITICAL: "red" };

/** Severity label; unknown server codes render raw. */
export function severityLabel(severity: string): string {
  return Object.hasOwn(m.severities, severity) ? m.severities[severity]! : severity;
}

/** Date-only deadline as dd/mm/yyyy (no timezone shift); anything else renders raw. */
export function formatDueDate(due: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(due);
  return match === null ? due : `${match[3]}/${match[2]}/${match[1]}`;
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
        <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
        <EmptyState title={m.selectProjectHint}>
          <a href="#/project-management">{m.selectProject}</a>
        </EmptyState>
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
  const [directory, setDirectory] = useState<MemberDirectory | null>(null);
  useEffect(() => {
    const next = new MemberDirectory(api, userId);
    setDirectory(next);
    void next.load(projectId);
    return () => next.dispose();
  }, [api, projectId, userId]);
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
  if (directory === null || session === null || session.api !== api || session.projectId !== projectId || session.userId !== userId) {
    return <p className="note">{desktopMessages.loading}</p>;
  }
  return (
    <IssueListContent
      api={api}
      controller={session.controller}
      directory={directory}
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
  directory,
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
  directory: MemberDirectory;
  events: PageProps["events"];
  timezone: string;
  projectId: string;
  userId: string | null;
  offlineDecision?: OfflineDecision;
  focusApi?: ServerFocusApi;
  contexts?: readonly RevitContext[];
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  useSyncExternalStore(directory.subscribe, directory.getState, directory.getState);
  const canCreate = directory.currentUserCan("issue.manage");
  const evidenceApi = evidenceApiOf(api);
  const [live, setLive] = useState<ProjectEventsController | null>(null);
  useEffect(() => {
    const next = new ProjectEventsController(events, projectId, LIVE_EVENT_TYPES);
    setLive(next);
    return () => next.dispose();
  }, [events, projectId]);
  const [q, setQ] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const pageRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const returnTo = useRef<{ id: string } | null>(null);
  const closeDetail = useCallback(() => {
    setOpenId((id) => {
      returnTo.current = id === null ? null : { id };
      return null;
    });
  }, []);
  // After a close, focus goes back to the row or card that was open, or to the heading when it is gone.
  useLayoutEffect(() => {
    const target = returnTo.current;
    if (openId !== null || target === null) return;
    returnTo.current = null;
    const opener = [...(pageRef.current?.querySelectorAll<HTMLElement>("[data-issue-id]") ?? [])].find(
      (el) => el.dataset.issueId === target.id,
    );
    (opener ?? headingRef.current)?.focus();
  }, [openId]);
  useEffect(() => {
    // One-shot hand-off from "create issue from capture"; a null take never overrides the user's choice.
    const id = pendingIssueOpen.take();
    if (id !== null) setOpenId(id);
  }, []);
  const [creating, setCreating] = useState(false);
  // Kept for the session in component state; the controller (and so the filters) outlives the switch.
  const [mode, setMode] = useState<"list" | "board">("list");
  const { list, filters, view, fieldError, counts, exportState } = state;
  const refreshCounts = useCallback(() => void controller.refreshCounts(), [controller]);
  // A change made in the detail panel (transition, edit): the rows, the board's columns and the counts follow it.
  const [boardVersion, setBoardVersion] = useState(0);
  const onIssueChanged = useCallback(() => {
    void controller.reload();
    void controller.refreshCounts();
    setBoardVersion((v) => v + 1);
  }, [controller]);
  const activeCard = controller.activeCard();
  const applyCard = (card: IssueCard) => {
    setQ("");
    void controller.applyCard(card);
  };
  const clearAll = () => {
    setQ("");
    void controller.clearFilters();
  };
  const members = directory.assignableMembers();
  const metric = (value: number | undefined) => (value === undefined ? m.noValue : String(value));
  const shown = counts.status === "ready" ? counts.counts : undefined;

  const tab = (id: IssueView, label: string, enabled: boolean) => (
    <button
      key={id}
      type="button"
      className={view === id ? "tab active" : "tab"}
      aria-pressed={view === id}
      disabled={!enabled}
      title={!enabled ? m.notSupported : undefined}
      onClick={() => void controller.setView(id)}
    >
      {label}
    </button>
  );

  return (
    <section className="issue-list-page" ref={pageRef}>
      <PageHeading
        headingRef={headingRef}
        eyebrow={m.eyebrow}
        title={m.title}
        lead={m.lead}
        actions={
          <div className="button-row">
            <button
              type="button"
              className="button"
              disabled={exportState.status === "exporting" || fieldError !== null}
              onClick={() => void controller.exportCsv()}
            >
              <Icon name="download" />{m.exportCsv}
            </button>
            {canCreate && (
              <button type="button" className="button primary" disabled={creating} onClick={() => setCreating(true)}>
                <Icon name="plus" />{issueCreateMessages.open}
              </button>
            )}
          </div>
        }
      />
      {exportState.status === "saved" && <Notice tone="green">{m.exportSaved}</Notice>}
      {exportState.status === "error" && (
        <Notice tone="red">
          {exportState.error === "EXPORT_TOO_LARGE" ? m.exportTooLarge : `${m.exportFailed} (${exportState.error})`}
        </Notice>
      )}
      <div className="issue-metrics">
        <MetricCard label={m.metricOpen} value={metric(shown?.open)} caption={m.metricCaption} icon="list" active={activeCard === "OPEN"} onClick={() => applyCard("OPEN")} />
        {controller.canSelect("MINE") ? (
          <MetricCard label={m.metricMine} value={metric(shown?.assignedToMe)} caption={m.metricCaption} icon="list" active={activeCard === "MINE"} onClick={() => applyCard("MINE")} />
        ) : (
          <MetricCard label={m.metricMine} value={metric(shown?.assignedToMe)} caption={m.metricCaption} icon="list" />
        )}
        {controller.canSelect("AWAITING_MY_REVIEW") ? (
          <MetricCard label={m.metricAwaiting} value={metric(shown?.awaitingMyReview)} caption={m.metricCaption} icon="list" active={activeCard === "AWAITING_MY_REVIEW"} onClick={() => applyCard("AWAITING_MY_REVIEW")} />
        ) : (
          <MetricCard label={m.metricAwaiting} value={metric(shown?.awaitingMyReview)} caption={m.metricCaption} icon="list" />
        )}
        <MetricCard label={m.metricOverdue} value={metric(shown?.overdue)} caption={m.metricCaption} icon="clock" active={activeCard === "OVERDUE"} onClick={() => applyCard("OVERDUE")} />
      </div>
      {counts.status === "error" && <Notice tone="red">{m.countsFailed} ({counts.error})</Notice>}
      {creating && canCreate && (
        <IssueCreateForm
          api={api}
          projectId={projectId}
          userId={userId}
          onCreated={() => {
            setCreating(false);
            void controller.reload();
            refreshCounts();
          }}
          onCancel={() => setCreating(false)}
          offlineDecision={offlineDecision}
          directory={directory}
          {...(evidenceApi === undefined ? {} : { evidenceApi })}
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
      <div className={openId === null ? "issue-layout" : "issue-layout selected"}>
      <div className="panel">
        <div className="tabs-compact" role="group" aria-label={m.displayMode}>
          {(["list", "board"] as const).map((id) => (
            <button
              key={id}
              type="button"
              className={mode === id ? "tab active" : "tab"}
              aria-pressed={mode === id}
              onClick={() => setMode(id)}
            >
              {id === "list" ? m.modeList : m.modeBoard}
            </button>
          ))}
        </div>
        <div className="tabs-compact" role="group" aria-label={m.views}>
          {tab("ALL", m.viewAll, true)}
          {tab("MINE", m.viewMine, controller.canSelect("MINE"))}
          {tab("CREATED", m.viewCreated, controller.canSelect("CREATED"))}
          {tab("AWAITING_MY_REVIEW", m.viewAwaitingReview, controller.canSelect("AWAITING_MY_REVIEW"))}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void controller.setFilters({ q });
          }}
        >
          <div className="issue-filters">
            <div className="search">
              <Icon name="search" />
              <label className="sr" htmlFor="issue-list-search">{m.search}</label>
              <input
                id="issue-list-search"
                type="search"
                value={q}
                placeholder={m.searchPlaceholder}
                autoComplete="off"
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
            <label className="sr" htmlFor="issue-list-status">{m.filterStatus}</label>
            <select
              id="issue-list-status"
              className="filter"
              value={filters.status ?? ""}
              onChange={(e) => void controller.setFilters({ status: e.target.value || undefined })}
            >
              <option value="">{m.anyOption}</option>
              {ISSUE_STATUSES.map((s) => (
                <option key={s} value={s}>{statusLabel(s)}</option>
              ))}
            </select>
            <label className="sr" htmlFor="issue-list-severity">{m.filterSeverity}</label>
            <select
              id="issue-list-severity"
              className="filter"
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
            <label className="sr" htmlFor="issue-list-assignee">{m.filterAssignee}</label>
            <select
              id="issue-list-assignee"
              className="filter"
              value={filters.assigneeId ?? ""}
              onChange={(e) => void controller.setFilters({ assigneeId: e.target.value || undefined })}
            >
              <option value="">{m.filterAssignee}: {m.anyOption}</option>
              {filters.assigneeId !== undefined && !members.some((x) => x.userId === filters.assigneeId) && (
                <option value={filters.assigneeId}>{directory.nameOf(filters.assigneeId)}</option>
              )}
              {members.map((x) => (
                <option key={x.userId} value={x.userId}>{directory.nameOf(x.userId)}</option>
              ))}
            </select>
            <label className="sr" htmlFor="issue-list-source">{m.filterSource}</label>
            <select
              id="issue-list-source"
              className="filter"
              value={filters.sourceKind ?? ""}
              onChange={(e) =>
                void controller.setFilters({ sourceKind: (e.target.value || undefined) as typeof filters.sourceKind })
              }
            >
              <option value="">{m.filterSource}: {m.anyOption}</option>
              {ISSUE_SOURCES.map((s) => (
                <option key={s} value={s}>{sourceLabel(s)}</option>
              ))}
            </select>
            <button type="submit" className="button small">{m.searchAction}</button>
            <button
              type="button"
              className="button ghost small"
              disabled={!controller.hasActiveFilters() && q === "" && filters.q === undefined}
              onClick={clearAll}
            >
              {m.clearFilters}
            </button>
          </div>
          <div className="issue-filter-line">
            <label className="check-label">
              <input
                type="checkbox"
                checked={filters.overdue === true}
                onChange={(e) => void controller.setFilters({ overdue: e.target.checked })}
              />
              {m.overdue}
            </label>
          </div>
          {fieldError !== null && <Notice tone="red">{fieldErrorMessage(fieldError)}</Notice>}
        </form>
        {mode === "list" && list.error !== null && (
          <Notice tone="red">
            {m.loadFailed} ({list.error})
            {isInvalidCursorError(list.error) && (
              <>
                {" "}
                <button type="button" className="button ghost small" onClick={() => void controller.reload()}>
                  {m.reload}
                </button>
              </>
            )}
          </Notice>
        )}
        {fieldError === null && mode === "board" && (
          <IssueBoard
            key={boardVersion}
            api={api}
            projectId={projectId}
            userId={userId}
            view={view}
            filters={filters}
            timezone={timezone}
            directory={directory}
            onOpen={setOpenId}
          />
        )}
        {fieldError === null && mode === "list" && (
          <>
            {!list.loading && list.items.length === 0 && list.error === null ? (
              <EmptyState title={m.emptyTitle}>{m.empty}</EmptyState>
            ) : (
              <IssueTable items={list.items} timezone={timezone} onOpen={setOpenId} directory={directory} />
            )}
            {list.notice !== null && <p className="note">{list.notice}</p>}
            {list.loading && <p className="note">{desktopMessages.loading}</p>}
            {list.nextCursor !== null && !list.capped && (
              <div className="table-bottom">
                <button type="button" className="button small" disabled={list.loading} onClick={() => void controller.loadMore()}>
                  {m.loadMore}
                </button>
              </div>
            )}
          </>
        )}
      </div>
      {openId !== null && (
        <IssueDetailPanel
          api={api}
          projectId={projectId}
          issueId={openId}
          directory={directory}
          timezone={timezone}
          {...(evidenceApi === undefined ? {} : { evidenceApi })}
          offlineDecision={offlineDecision}
          focusApi={focusApi}
          contexts={contexts}
          onClose={closeDetail}
          onIssueChanged={onIssueChanged}
        />
      )}
      </div>
    </section>
  );
}

function IssueChangedBanner({ live, onReload }: { live: ProjectEventsController; onReload: () => Promise<void> }) {
  const { pending } = useSyncExternalStore(live.subscribe, live.getState, live.getState);
  if (!pending) return null;
  return (
    <Notice tone="blue">
      {m.eventsChanged}{" "}
      <button type="button" className="button ghost small" onClick={() => void onReload()}>
        {m.reload}
      </button>
    </Notice>
  );
}

export function IssueTable({
  items,
  timezone,
  onOpen,
  directory = EMPTY_DIRECTORY,
}: {
  items: readonly IssueItem[];
  timezone: string;
  onOpen?: (issueId: string) => void;
  directory?: MemberDirectory;
}) {
  useSyncExternalStore(directory.subscribe, directory.getState, directory.getState);
  const now = new Date();
  return (
    <div className="table-scroll">
      <table className="data-table issue-table">
        <thead>
          <tr>
            <th scope="col">{m.colCode}</th>
            <th scope="col">{m.colTitle}</th>
            <th scope="col">{m.colStatus}</th>
            <th scope="col" className="issue-priority">{m.colSeverity}</th>
            <th scope="col" className="issue-due">{m.colDueDate}</th>
            <th scope="col" className="issue-assignee">{m.colAssignee}</th>
            <th scope="col">{m.colSource}</th>
            <th scope="col">{m.colCreatedAt}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id}>
              <td className="issue-code">{i.code}</td>
              <td>
                {onOpen === undefined ? (
                  i.title
                ) : (
                  <button type="button" className="link-button" data-issue-id={i.id} onClick={() => onOpen(i.id)}>{i.title}</button>
                )}
              </td>
              <td>
                <Badge tone={statusTone(i.status)}>
                  <span aria-hidden="true">{statusIcon(i.status)} </span>
                  {statusLabel(i.status)}
                </Badge>
              </td>
              <td className="issue-priority">
                {i.severity === undefined ? m.noValue : <Badge tone={SEVERITY_TONES[i.severity] ?? "gray"}>{severityLabel(i.severity)}</Badge>}
              </td>
              {isOverdue({ status: i.status, dueDate: i.dueDate }, now, timezone) ? (
                <td className="issue-due overdue">
                  {formatDueDate(i.dueDate ?? "")}{" "}
                  <span className="overdue-mark"><Icon name="alert" />{m.overdueMark}</span>
                </td>
              ) : (
                <td className="issue-due">{i.dueDate ? formatDueDate(i.dueDate) : m.noValue}</td>
              )}
              <td className="issue-assignee"><PersonName {...directory.label(i.assigneeId)} /></td>
              <td>{sourceLabel(i.source.kind)}</td>
              <td>{formatCreatedAt(i.createdAt, timezone)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The upload bridge calls, or undefined when the host does not provide all of them. */
function evidenceApiOf(api: IssueListPageApi): IssueEvidenceApi | undefined {
  const pick = api.assets?.pick;
  const upload = api.assets?.upload;
  const finalizeUpload = api.shared.finalizeUpload;
  if (pick === undefined || upload === undefined || finalizeUpload === undefined) return undefined;
  return { assets: { pick, upload }, shared: { finalizeUpload } };
}

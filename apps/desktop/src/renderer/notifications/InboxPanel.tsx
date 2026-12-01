import { useEffect, useState, useSyncExternalStore } from "react";
import type { BridgeApi, EventApi } from "@mach-bim/desktop-preload";
import { unreadLoadedCount } from "@mach-bim/settings-core";
import { formatInZone } from "../format-time.js";
import type { PreferencesStore } from "../preferences-store.js";
import { inboxMessages, notificationSentence } from "../messages.js";
import { buildRoute } from "@mach-bim/app-routes";
import type { CurrentProjectStore } from "../current-project.js";
import { ProjectEventsController } from "../project-events.js";
import { InboxController, type InboxViewState } from "./inbox-controller.js";
import { EmptyState, Notice } from "../ui/components.js";
import { Icon } from "../ui/icons.js";
import "./inbox.css";

export function InboxView({
  view,
  timeZone,
  open,
  onToggle,
  onLoadMore,
  onReload,
  onAck,
  onOpen,
}: {
  view: InboxViewState;
  /** Display timezone preference: notifications are cross-project and carry no project timezone. */
  timeZone: string;
  open: boolean;
  onToggle: () => void;
  onLoadMore: () => void;
  onReload: () => void;
  onAck: (id: string) => void;
  onOpen?: (id: string) => void;
}) {
  const { inbox, loading, acking, error, projectNames, denied } = view;
  const canReload = inbox.needsReload || (error !== null && inbox.items.length === 0 && inbox.nextCursor === null);
  const unread = unreadLoadedCount(inbox);
  return (
    <section className="inbox" aria-label={inboxMessages.toggle}>
      <button type="button" className="icon-button bell" aria-expanded={open} onClick={onToggle}>
        <Icon name="bell" />
        <span className="sr">{inboxMessages.toggle} ({unread} {inboxMessages.unread})</span>
        {unread > 0 && <span className="bell-count" aria-hidden="true">{unread}</span>}
      </button>
      {open && (
        <div className="inbox-popover">
          {error !== null && <Notice tone="red">{inboxMessages.failed} ({error})</Notice>}
          {denied && <Notice tone="red">{inboxMessages.denied}</Notice>}
          {inbox.needsReload && <p className="inbox-hint">{inboxMessages.needsReload}</p>}
          {canReload && (
            <button type="button" className="button small" disabled={loading} onClick={onReload}>{inboxMessages.reload}</button>
          )}
          {loading && <p className="inbox-hint">{inboxMessages.loading}</p>}
          {!loading && !inbox.needsReload && error === null && inbox.items.length === 0 && (
            <EmptyState title={inboxMessages.empty} icon="bell" />
          )}
          <ul>
            {inbox.items.map((n) => {
              const isUnread = n.readAt === null;
              return (
                <li key={n.id} className={`notification-item${isUnread ? "" : " read"}`}>
                  {isUnread && <span className="notification-dot" aria-hidden="true" />}
                  <div className="notification-body">
                    <strong>{notificationSentence(n)}</strong>
                    {projectNames[n.projectId] !== undefined && <span>{inboxMessages.inProject(projectNames[n.projectId] ?? "")}</span>}
                    <small>
                      <time dateTime={n.createdAt}>{formatInZone(n.createdAt, timeZone)}</time>{" "}
                      <span className="notification-state">{isUnread ? inboxMessages.unreadLabel : inboxMessages.read}</span>
                    </small>
                  </div>
                  {onOpen !== undefined && n.issueId !== undefined && (
                    <button type="button" className="link-button" onClick={() => onOpen(n.id)}>{inboxMessages.open}</button>
                  )}
                  {isUnread && (
                    <button type="button" className="link-button" disabled={acking.includes(n.id)} onClick={() => onAck(n.id)}>
                      {inboxMessages.markRead}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {inbox.nextCursor !== null && !inbox.needsReload && (
            <button type="button" className="button small" disabled={loading} onClick={onLoadMore}>{inboxMessages.loadMore}</button>
          )}
        </div>
      )}
    </section>
  );
}

const ISSUE_EVENT_TYPES = ["issue.assigned", "issue.transitioned", "issue.commented"] as const;

/**
 * Re-reads the inbox on an issue event of the project, and after an event gap (which pauses the
 * subscription until acknowledged). Acknowledging before the read means an event during the read
 * raises `pending` again and queues one more refresh. Returns the disposer.
 */
export function refreshOnIssueEvents(
  events: Pick<EventApi, "subscribe">,
  projectId: string,
  inbox: Pick<InboxController, "refresh">,
): () => void {
  const live = new ProjectEventsController(events, projectId, ISSUE_EVENT_TYPES);
  live.subscribe(() => {
    if (!live.getState().pending) return;
    live.acknowledge();
    void inbox.refresh();
  });
  return () => live.dispose();
}

/** Signed-in inbox. Mounted only while signed in, so unmount (sign-out) disposes the controller. */
export function InboxPanel({
  api,
  events,
  project,
  preferences,
}: {
  api: Pick<BridgeApi, "shared">;
  events: Pick<EventApi, "subscribe">;
  project: CurrentProjectStore;
  preferences: PreferencesStore;
}) {
  const [controller, setController] = useState<InboxController | null>(null);
  useEffect(() => {
    // Each effect setup owns a fresh controller, including StrictMode's setup replay.
    const current = new InboxController(api, undefined, {
      openIssue: ({ projectId, issueId, project: selected }) => {
        if (project.getState()?.projectId !== projectId) project.select(selected);
        // The route itself requests the one-shot open (App), so an unchanged hash leaves nothing stale.
        window.location.hash = `#/${buildRoute({ id: "issues", issueId })}`;
      },
    });
    setController(current);
    // Unread count at app start, without opening the panel. Deferred so StrictMode's setup replay
    // only loads for the surviving controller.
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) void current.open();
    });
    return () => {
      disposed = true;
      current.dispose();
    };
  }, [api, project]);
  const currentProject = useSyncExternalStore(project.subscribe, project.getState, project.getState);
  const projectId = currentProject?.projectId;
  useEffect(() => {
    if (controller === null || projectId === undefined) return;
    return refreshOnIssueEvents(events, projectId, controller);
  }, [controller, events, projectId]);
  return controller === null ? null : <ConnectedInbox controller={controller} preferences={preferences} />;
}

function ConnectedInbox({ controller, preferences }: { controller: InboxController; preferences: PreferencesStore }) {
  const [open, setOpen] = useState(false);
  const view = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { timezoneDisplay } = useSyncExternalStore(preferences.subscribe, preferences.getState, preferences.getState);
  return (
    <InboxView
      view={view}
      timeZone={timezoneDisplay}
      open={open}
      onToggle={() => setOpen(!open)}
      onLoadMore={() => void controller.loadMore()}
      onReload={() => void controller.reload()}
      onAck={(id) => void controller.ack(id)}
      onOpen={(id) => void controller.openNotification(id)}
    />
  );
}

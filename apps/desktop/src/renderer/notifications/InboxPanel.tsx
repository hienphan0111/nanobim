import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { BridgeApi } from "@mach-bim/desktop-preload";
import { unreadLoadedCount } from "@mach-bim/settings-core";
import { inboxMessages } from "../messages.js";
import { InboxController, type InboxViewState } from "./inbox-controller.js";

/** OS locale and timezone: notifications are cross-project and carry no project timezone. */
const formatCreatedAt = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

export function InboxView({
  view,
  open,
  onToggle,
  onLoadMore,
  onReload,
  onAck,
}: {
  view: InboxViewState;
  open: boolean;
  onToggle: () => void;
  onLoadMore: () => void;
  onReload: () => void;
  onAck: (id: string) => void;
}) {
  const { inbox, loading, acking, error } = view;
  return (
    <section aria-label={inboxMessages.toggle}>
      <button type="button" aria-expanded={open} onClick={onToggle}>
        {inboxMessages.toggle} ({unreadLoadedCount(inbox)} {inboxMessages.unread})
      </button>
      {open && (
        <div>
          {error !== null && <p role="alert">{inboxMessages.failed} ({error})</p>}
          {inbox.needsReload && (
            <>
              <p>{inboxMessages.needsReload}</p>
              <button type="button" disabled={loading} onClick={onReload}>{inboxMessages.reload}</button>
            </>
          )}
          {loading && <p>{inboxMessages.loading}</p>}
          {!loading && !inbox.needsReload && inbox.items.length === 0 && <p>{inboxMessages.empty}</p>}
          <ul>
            {inbox.items.map((n) => (
              <li key={n.id}>
                <span>{inboxMessages.type}: {n.type}</span>{" "}
                <span>{inboxMessages.project}: {n.projectId}</span>{" "}
                <time dateTime={n.createdAt}>{formatCreatedAt(n.createdAt)}</time>{" "}
                <strong>{n.readAt === null ? inboxMessages.unreadLabel : inboxMessages.read}</strong>
                {n.readAt === null && (
                  <button type="button" disabled={acking.includes(n.id)} onClick={() => onAck(n.id)}>
                    {inboxMessages.markRead}
                  </button>
                )}
              </li>
            ))}
          </ul>
          {inbox.nextCursor !== null && !inbox.needsReload && (
            <button type="button" disabled={loading} onClick={onLoadMore}>{inboxMessages.loadMore}</button>
          )}
        </div>
      )}
    </section>
  );
}

/** Signed-in inbox. Mounted only while signed in, so unmount (sign-out) disposes the controller. */
export function InboxPanel({ api }: { api: Pick<BridgeApi, "shared"> }) {
  const controller = useMemo(() => new InboxController(api), [api]);
  const [open, setOpen] = useState(false);
  useEffect(() => () => controller.dispose(), [controller]);
  const view = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  return (
    <InboxView
      view={view}
      open={open}
      onToggle={() => {
        if (!open) void controller.open();
        setOpen(!open);
      }}
      onLoadMore={() => void controller.loadMore()}
      onReload={() => void controller.reload()}
      onAck={(id) => void controller.ack(id)}
    />
  );
}

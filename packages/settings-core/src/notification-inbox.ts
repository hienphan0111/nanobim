import { validate } from "@mach-bim/contracts/browser";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type InboxNotification = BridgeResult<"shared.ackNotification">;

export type InboxFilters = { q?: string; status?: string; discipline?: string };

export type InboxState = {
  items: InboxNotification[];
  nextCursor: string | null;
  snapshotToken: string | null;
  filters: InboxFilters;
  limit: number;
  needsReload: boolean;
};

export type NotificationsQuery = {
  cursor?: string;
  limit: number;
  q?: string;
  status?: string;
  discipline?: string;
};

export type InboxError = { code: "invalidPage" | "invalidNotification" | "invalidLimit" };

export type ApplyResult = { state: InboxState; needsReload: boolean; error?: InboxError };

export const DEFAULT_INBOX_LIMIT = 50;

export function createInbox(): InboxState {
  return {
    items: [],
    nextCursor: null,
    snapshotToken: null,
    filters: {},
    limit: DEFAULT_INBOX_LIMIT,
    needsReload: false,
  };
}

export function setInboxFilters(state: InboxState, filters: InboxFilters): InboxState {
  return { ...state, filters: { ...filters }, items: [], nextCursor: null, snapshotToken: null, needsReload: false };
}

export function setInboxLimit(state: InboxState, limit: number): InboxState {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return state;
  return { ...state, limit };
}

export function hasMore(state: InboxState): boolean {
  return state.nextCursor !== null;
}

export function toGetNotificationsPayload(state: InboxState): { query: NotificationsQuery } {
  if (!Number.isInteger(state.limit) || state.limit < 1 || state.limit > 100) {
    throw new Error("limit must be an integer between 1 and 100");
  }
  if (state.filters.q && Array.from(state.filters.q).length > 200) {
    throw new Error("q must be at most 200 characters");
  }
  const query: NotificationsQuery = { limit: state.limit };
  if (state.nextCursor !== null && !state.needsReload) query.cursor = state.nextCursor;
  if (state.filters.q) query.q = state.filters.q;
  if (state.filters.status) query.status = state.filters.status;
  if (state.filters.discipline) query.discipline = state.filters.discipline;
  return { query };
}

function merge(existing: InboxNotification, incoming: InboxNotification): InboxNotification {
  if (existing.readAt !== null) return existing;
  return incoming.readAt !== null ? incoming : existing;
}

export function applyPage(state: InboxState, page: unknown): ApplyResult {
  if (!validate("notification-list", page).ok) {
    return { state, needsReload: state.needsReload, error: { code: "invalidPage" } };
  }
  const p = page as BridgeResult<"shared.getNotifications">;
  const isFirst = state.snapshotToken === null && state.items.length === 0 && state.nextCursor === null;
  if (
    !isFirst &&
    state.snapshotToken !== null &&
    p.snapshotToken !== undefined &&
    p.snapshotToken !== state.snapshotToken
  ) {
    return {
      state: { ...state, items: [], nextCursor: null, snapshotToken: null, needsReload: true },
      needsReload: true,
    };
  }
  const items = [...state.items];
  const index = new Map(items.map((n, i) => [n.id, i]));
  for (const n of p.items) {
    const at = index.get(n.id);
    if (at === undefined) {
      index.set(n.id, items.length);
      items.push(n);
    } else {
      const current = items[at];
      items[at] = current ? merge(current, n) : n;
    }
  }
  return {
    state: {
      ...state,
      items,
      nextCursor: p.nextCursor,
      // Only page 1 establishes the snapshot; later tokens cannot enable the mismatch rule.
      snapshotToken: isFirst ? p.snapshotToken ?? null : state.snapshotToken,
      needsReload: false,
    },
    needsReload: false,
  };
}

export function buildAckPayload(notificationId: string): { path: { notificationId: string } } {
  return { path: { notificationId } };
}

/** Marks read only from a server-returned notification; otherwise state is unchanged. */
export function applyAck(state: InboxState, notification: unknown): InboxState {
  if (!validate("notification", notification).ok) return state;
  const n = notification as InboxNotification;
  if (n.readAt === null) return state;
  const readAt = n.readAt;
  if (!state.items.some((i) => i.id === n.id)) return state;
  return { ...state, items: state.items.map((i) => (i.id === n.id ? { ...i, readAt } : i)) };
}

export function unreadLoadedCount(state: InboxState): number {
  return state.items.filter((n) => n.readAt === null).length;
}

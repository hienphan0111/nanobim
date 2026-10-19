import type { BridgeApi } from "@mach-bim/desktop-preload";
import {
  applyAck,
  applyPage,
  buildAckPayload,
  createInbox,
  toGetNotificationsPayload,
  type InboxState,
} from "@mach-bim/settings-core";

export interface InboxViewState {
  inbox: InboxState;
  loading: boolean;
  /** Notification ids with an ack in flight. */
  acking: readonly string[];
  /** Bridge/validation error code of the last failed call, or null. */
  error: string | null;
}

type InboxApi = { shared: Pick<BridgeApi["shared"], "getNotifications" | "ackNotification"> };

/**
 * Drives the in-app inbox through settings-core. Items are marked read only from the
 * server's ack result. Framework-free; `dispose()` makes late responses no-ops.
 */
export class InboxController {
  private state: InboxViewState = { inbox: createInbox(), loading: false, acking: [], error: null };
  private readonly listeners = new Set<() => void>();
  /** One intentId per (notificationId, click); kept until the ack succeeds so retries reuse it. */
  private readonly intents = new Map<string, string>();
  private disposed = false;
  private opened = false;

  constructor(
    private readonly api: InboxApi,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
  ) {}

  getState = (): InboxViewState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Loads the first page the first time the panel is opened. */
  open(): Promise<void> {
    if (this.opened || this.disposed) return Promise.resolve();
    this.opened = true;
    return this.fetchPage();
  }

  loadMore(): Promise<void> {
    const { inbox } = this.state;
    if (this.disposed || this.state.loading || inbox.needsReload || inbox.nextCursor === null) {
      return Promise.resolve();
    }
    return this.fetchPage();
  }

  /** Clears the list and fetches page 1 again; only called from the explicit reload button. */
  reload(): Promise<void> {
    if (this.disposed || this.state.loading) return Promise.resolve();
    this.state = { ...this.state, inbox: createInbox(), error: null };
    return this.fetchPage();
  }

  async ack(notificationId: string): Promise<void> {
    if (this.disposed || this.state.acking.includes(notificationId)) return;
    let intentId = this.intents.get(notificationId);
    if (intentId === undefined) {
      intentId = this.newIntentId();
      this.intents.set(notificationId, intentId);
    }
    this.set({ acking: [...this.state.acking, notificationId], error: null });
    let error: string | null = null;
    let acked: unknown;
    try {
      const frame = await this.api.shared.ackNotification(
        buildAckPayload(notificationId),
        { intentId },
      );
      if ("error" in frame) error = frame.error.code;
      else acked = frame.result;
    } catch {
      error = "REQUEST_FAILED";
    }
    if (this.disposed) return;
    const acking = this.state.acking.filter((id) => id !== notificationId);
    if (error !== null) {
      this.set({ acking, error });
      return;
    }
    const matchesRequest = typeof acked === "object" && acked !== null && "id" in acked && acked.id === notificationId;
    const inbox = matchesRequest ? applyAck(this.state.inbox, acked) : this.state.inbox;
    const marked = inbox !== this.state.inbox;
    if (marked) this.intents.delete(notificationId);
    this.set({ acking, inbox, error: marked ? null : "invalidNotification" });
  }

  dispose(): void {
    this.disposed = true;
    this.intents.clear();
    this.listeners.clear();
  }

  private async fetchPage(): Promise<void> {
    let payload: ReturnType<typeof toGetNotificationsPayload>;
    try {
      payload = toGetNotificationsPayload(this.state.inbox);
    } catch {
      this.set({ error: "invalidLimit" });
      return;
    }
    this.set({ loading: true, error: null });
    let error: string | null = null;
    let page: unknown;
    try {
      const frame = await this.api.shared.getNotifications(payload);
      if ("error" in frame) error = frame.error.code;
      else page = frame.result;
    } catch {
      error = "REQUEST_FAILED";
    }
    if (this.disposed) return;
    if (error !== null) {
      this.set({ loading: false, error });
      return;
    }
    const applied = applyPage(this.state.inbox, page);
    if (applied.error !== undefined) {
      // Never keep a partially applied list: drop it and require an explicit reload.
      this.set({ loading: false, inbox: { ...createInbox(), needsReload: true }, error: applied.error.code });
      return;
    }
    this.set({ loading: false, inbox: applied.state });
  }

  private set(patch: Partial<InboxViewState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
}

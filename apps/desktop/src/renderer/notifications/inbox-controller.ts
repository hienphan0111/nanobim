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
  /** Project names by id, resolved with `getProject`; an id that failed to resolve is absent. */
  projectNames: Readonly<Record<string, string>>;
  /** True after a click whose issue could not be opened because access is gone. */
  denied: boolean;
  loading: boolean;
  /** Notification ids with an ack in flight. */
  acking: readonly string[];
  /** Bridge/validation error code of the last failed call, or null. */
  error: string | null;
}

type InboxApi = {
  shared: Pick<BridgeApi["shared"], "getNotifications" | "ackNotification" | "getProject" | "getIssue">;
};

/** What the controller needs from the app shell to open an issue. */
export interface InboxHost {
  /** Called once access is confirmed: switches project when needed and navigates to the issue. */
  openIssue(target: { projectId: string; issueId: string; project: SelectedProject }): void;
}

export interface SelectedProject {
  projectId: string;
  code: string;
  name: string;
  timezone: string;
}

const isAccessDenied = (frame: { statusCode?: number; error?: { code: string } }): boolean =>
  frame.statusCode === 403 || frame.statusCode === 404 || frame.error?.code === "FORBIDDEN" || frame.error?.code === "NOT_FOUND";

/**
 * Drives the in-app inbox through settings-core. Items are marked read only from the
 * server's ack result. Framework-free; `dispose()` makes late responses no-ops.
 */
export class InboxController {
  private state: InboxViewState = {
    inbox: createInbox(),
    projectNames: {},
    denied: false,
    loading: false,
    acking: [],
    error: null,
  };
  private refreshQueued = false;
  private readonly requestedProjects = new Set<string>();
  private readonly listeners = new Set<() => void>();
  /** One intentId per (notificationId, click); kept until the ack succeeds so retries reuse it. */
  private readonly intents = new Map<string, string>();
  private disposed = false;
  private opened = false;

  constructor(
    private readonly api: InboxApi,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
    private readonly host?: InboxHost,
  ) {}

  getState = (): InboxViewState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Loads the first page once; called at app start so the unread count shows before the panel is opened. */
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

  /**
   * Re-reads page 1 after an issue event. The loaded list is replaced only when the fresh page
   * is valid; a failure keeps what is shown. Overlapping calls collapse into one follow-up read.
   */
  async refresh(): Promise<void> {
    if (this.disposed) return;
    if (this.state.loading) {
      this.refreshQueued = true;
      return;
    }
    if (!this.opened) return this.open();
    const fresh = createInbox();
    this.set({ loading: true });
    let page: unknown;
    try {
      const frame = await this.api.shared.getNotifications(toGetNotificationsPayload(fresh));
      if (!("error" in frame)) page = frame.result;
    } catch {
      // keep the current list
    }
    if (this.disposed) return;
    const applied = page === undefined ? undefined : applyPage(fresh, page);
    if (applied !== undefined && applied.error === undefined) {
      this.set({ loading: false, inbox: applied.state });
      void this.resolveProjectNames(applied.state.items);
    } else {
      this.set({ loading: false });
    }
    if (this.refreshQueued) {
      this.refreshQueued = false;
      await this.refresh();
    }
  }

  /**
   * Click on a notification: ack, then (switching project if needed) check access with `getIssue`.
   * The server decides access; a 403/404 opens nothing and flags `denied`.
   */
  async openNotification(notificationId: string): Promise<void> {
    const n = this.state.inbox.items.find((i) => i.id === notificationId);
    if (n === undefined || this.disposed || this.host === undefined) return;
    this.set({ denied: false });
    if (n.readAt === null) await this.ack(notificationId);
    if (this.disposed) return;
    const { projectId } = n;
    const issueId = n.issueId;
    if (issueId === undefined) {
      this.set({ denied: true });
      return;
    }
    let project: SelectedProject | undefined;
    try {
      const frame = await this.api.shared.getProject({ path: { projectId } });
      if ("error" in frame) {
        this.set(isAccessDenied(frame) ? { denied: true } : { error: frame.error.code });
        return;
      }
      const { code, name, timezone } = frame.result;
      project = { projectId, code, name, timezone };
    } catch {
      if (!this.disposed) this.set({ error: "REQUEST_FAILED" });
      return;
    }
    try {
      const frame = await this.api.shared.getIssue({ path: { projectId, issueId } });
      if (this.disposed) return;
      if ("error" in frame) {
        this.set(isAccessDenied(frame) ? { denied: true } : { error: frame.error.code });
        return;
      }
    } catch {
      if (!this.disposed) this.set({ error: "REQUEST_FAILED" });
      return;
    }
    this.host.openIssue({ projectId, issueId, project });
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
    void this.resolveProjectNames(applied.state.items);
  }

  private async resolveProjectNames(items: readonly { projectId: string }[]): Promise<void> {
    const ids = [...new Set(items.map((i) => i.projectId))].filter((id) => !this.requestedProjects.has(id));
    await Promise.all(
      ids.map(async (projectId) => {
        this.requestedProjects.add(projectId);
        try {
          const frame = await this.api.shared.getProject({ path: { projectId } });
          if (this.disposed) return;
          if ("error" in frame) {
            this.requestedProjects.delete(projectId);
            return;
          }
          this.set({ projectNames: { ...this.state.projectNames, [projectId]: frame.result.name } });
        } catch {
          this.requestedProjects.delete(projectId);
        }
      }),
    );
  }

  private set(patch: Partial<InboxViewState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
}

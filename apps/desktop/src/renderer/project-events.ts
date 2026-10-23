import type { EventApi, EventHandler, Unsubscribe } from "@mach-bim/desktop-preload";

export interface ProjectEventsState {
  status: "idle" | "subscribing" | "live" | "failed";
  /** True when the project's list changed (or events were missed) and must be re-queried. */
  pending: boolean;
  lastEventId: string | null;
}

/**
 * Framework-free live-update signal for one project: it never renders event payloads, it only
 * says "re-query". A rejected subscribe ends in `failed` without retrying.
 */
export class ProjectEventsController {
  private state: ProjectEventsState = { status: "idle", pending: false, lastEventId: null };
  private readonly listeners = new Set<() => void>();
  private readonly types: ReadonlySet<string>;
  private disposed = false;
  private gapped = false;
  private unsubscribe: Unsubscribe | null = null;
  private generation = 0;

  constructor(
    private readonly events: Pick<EventApi, "subscribe">,
    private readonly projectId: string,
    types: readonly string[],
    /** Called for each accepted event (type and project match) before `pending` is raised. */
    private readonly onMatch?: (event: Parameters<EventHandler>[0]) => void,
  ) {
    this.types = new Set(types);
    this.start();
  }

  getState = (): ProjectEventsState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Call after the list was re-queried. A paused (gapped) subscription is replaced by a fresh one. */
  acknowledge(): void {
    if (this.disposed) return;
    this.set({ pending: false });
    if (!this.gapped) return;
    this.gapped = false;
    this.stop();
    this.start();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.listeners.clear();
  }

  private start(): void {
    const generation = ++this.generation;
    const current = (): boolean => !this.disposed && generation === this.generation;
    this.set({ status: "subscribing" });
    this.events
      .subscribe(
        { path: { projectId: this.projectId } },
        (event) => {
          if (current()) this.onEvent(event);
        },
        {
          onGap: () => {
            if (!current()) return;
            this.gapped = true;
            this.set({ pending: true });
          },
        },
      )
      .then(
        (unsubscribe) => {
          if (!current()) {
            unsubscribe();
            return;
          }
          this.unsubscribe = unsubscribe;
          this.set({ status: "live" });
        },
        () => {
          if (current()) this.set({ status: "failed" });
        },
      );
  }

  private stop(): void {
    this.generation++;
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    unsubscribe?.();
  }

  private onEvent(event: Parameters<EventHandler>[0]): void {
    if (typeof event.type !== "string" || !this.types.has(event.type)) return;
    if (event.projectId !== this.projectId) return;
    this.onMatch?.(event);
    this.set({ pending: true, lastEventId: event.eventId });
  }

  /** Publishes only when something actually changed. */
  private set(patch: Partial<ProjectEventsState>): void {
    const next = { ...this.state, ...patch };
    if (next.status === this.state.status && next.pending === this.state.pending && next.lastEventId === this.state.lastEventId) {
      return;
    }
    this.state = next;
    for (const l of [...this.listeners]) l();
  }
}

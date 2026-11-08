import type { BridgeApi } from "@mach-bim/desktop-preload";

export type IssueImageApi = { assets: Pick<BridgeApi["assets"], "getViewpointImage"> };

export type IssueImageState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; url: string }
  | { kind: "notReady" }
  | { kind: "error" };

const IDLE: IssueImageState = { kind: "idle" };

/**
 * Loads the image attached to an issue's viewpoint. Display only: only the handle URL is kept.
 * No polling: a not-ready source waits for an explicit reload(). Late replies are dropped.
 */
export class IssueImageController {
  private state: IssueImageState = IDLE;
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private target: { projectId: string; viewpointId: string } | null = null;

  constructor(private readonly api: IssueImageApi) {}

  getState = (): IssueImageState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  load(projectId: string, viewpointId: string): Promise<void> {
    this.target = { projectId, viewpointId };
    return this.run();
  }

  reload(): Promise<void> {
    return this.target === null ? Promise.resolve() : this.run();
  }

  /** Forgets the target and drops any reply still in flight. */
  dispose(): void {
    this.generation += 1;
    this.target = null;
    this.listeners.clear();
  }

  private async run(): Promise<void> {
    const target = this.target;
    if (target === null) return;
    const gen = ++this.generation;
    this.set({ kind: "loading" });
    let next: IssueImageState;
    try {
      const frame = await this.api.assets.getViewpointImage(target);
      if ("error" in frame) {
        next = frame.error.code === "SOURCE_NOT_READY" ? { kind: "notReady" } : { kind: "error" };
      } else {
        next = { kind: "ready", url: frame.result.imageUrl };
      }
    } catch {
      next = { kind: "error" };
    }
    if (gen === this.generation) this.set(next);
  }

  private set(next: IssueImageState): void {
    this.state = next;
    for (const l of [...this.listeners]) l();
  }
}

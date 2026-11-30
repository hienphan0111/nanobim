import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type IssueFindingStatus = BridgeResult<"shared.getIssueFindingStatus">;
export type IssueFindingStatusApi = { shared: Pick<BridgeApi["shared"], "getIssueFindingStatus"> };

export type IssueFindingStatusState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "loaded"; status: IssueFindingStatus }
  | { kind: "failed"; errorKind: string };

/** Loads the latest rescan outcome of an issue's finding; only issues with a finding are requested. */
export class IssueFindingStatusController {
  private state: IssueFindingStatusState = { kind: "idle" };
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly api: IssueFindingStatusApi,
    private readonly projectId: string,
    private readonly issueId: string,
    private readonly findingId: string | null | undefined,
  ) {}

  getState = (): IssueFindingStatusState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  load(): Promise<void> {
    return this.run();
  }

  reload(): Promise<void> {
    return this.run();
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.listeners.clear();
  }

  private async run(): Promise<void> {
    if (this.disposed || this.findingId === null || this.findingId === undefined) return;
    const generation = ++this.generation;
    this.set({ kind: "loading" });
    let next: IssueFindingStatusState;
    try {
      const frame = await this.api.shared.getIssueFindingStatus({ path: { projectId: this.projectId, issueId: this.issueId } });
      if ("error" in frame) next = { kind: "failed", errorKind: frame.statusCode === 404 ? "NOT_FOUND" : frame.error.code };
      else if (frame.result.issueId !== this.issueId) next = { kind: "failed", errorKind: "INVALID_RESPONSE" };
      else next = { kind: "loaded", status: frame.result };
    } catch {
      next = { kind: "failed", errorKind: "REQUEST_FAILED" };
    }
    if (this.disposed || generation !== this.generation) return;
    this.set(next);
  }

  private set(next: IssueFindingStatusState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}

import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type SnapshotPublishApi = Pick<BridgeApi["desktop"], "publishSnapshot">;
export type PublishedSnapshot = BridgeResult<"desktop.publishSnapshot">;
export type SnapshotPublishInput = Parameters<SnapshotPublishApi["publishSnapshot"]>[0];

export type SnapshotPublishState =
  | { kind: "IDLE" }
  | { kind: "PUBLISHING" }
  | { kind: "PUBLISHED"; snapshot: PublishedSnapshot }
  | { kind: "FAILED"; code: string };

/** Publishes an agent snapshot to the server, one call at a time; late replies of an older generation are dropped. */
export class SnapshotPublishController {
  private state: SnapshotPublishState = { kind: "IDLE" };
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private key: string | undefined;

  constructor(private readonly api: SnapshotPublishApi) {}

  getState = (): SnapshotPublishState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** New agent snapshot or project change: drops the state and any in-flight reply. No-op only for the same key while IDLE. */
  reset(generationKey?: string): void {
    if (generationKey !== undefined && generationKey === this.key && this.state.kind === "IDLE") return;
    this.key = generationKey;
    this.generation++;
    this.setState({ kind: "IDLE" });
  }

  async publish(input: SnapshotPublishInput): Promise<void> {
    if (this.state.kind === "PUBLISHING") return;
    const generation = ++this.generation;
    this.setState({ kind: "PUBLISHING" });
    let next: SnapshotPublishState;
    try {
      const frame = await this.api.publishSnapshot(input);
      next = "error" in frame ? { kind: "FAILED", code: frame.error.code } : { kind: "PUBLISHED", snapshot: frame.result };
    } catch {
      next = { kind: "FAILED", code: "AGENT_UNAVAILABLE" };
    }
    if (generation !== this.generation) return;
    this.setState(next);
  }

  private setState(state: SnapshotPublishState): void {
    this.state = state;
    for (const l of this.listeners) l();
  }
}

import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { createEtagStore } from "@mach-bim/issue-core";

export type IssueDto = BridgeResult<"shared.getIssue">;
export type IssueDetailApi = { shared: Pick<BridgeApi["shared"], "getIssue"> };

export interface IssueDetailState {
  status: "idle" | "loading" | "ready" | "error";
  issue: IssueDto | null;
  /** Opaque ETag of the last successful response, byte for byte; null when the frame had none. */
  etag: string | null;
  error: string | null;
}

/**
 * One issue's detail read plus its ETag. Late replies (older epoch or after dispose) are dropped.
 */
export class IssueDetailController {
  private state: IssueDetailState = { status: "idle", issue: null, etag: null, error: null };
  private readonly listeners = new Set<() => void>();
  private etags = createEtagStore();
  private epoch = 0;
  private disposed = false;

  constructor(
    private readonly api: IssueDetailApi,
    private readonly projectId: string,
    private readonly issueId: string,
  ) {}

  getState = (): IssueDetailState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Header for the next mutation, or undefined when the server sent no ETag. */
  ifMatch(): { "If-Match": string } | undefined {
    return this.etags.ifMatchFor(this.resource());
  }

  /** Adopts a mutation response atomically; without its ETag, writes wait for a reload. */
  applyIssue(issue: IssueDto, etag?: string): void {
    if (this.disposed || issue.id !== this.issueId || issue.projectId !== this.projectId) return;
    this.epoch++;
    this.etags = createEtagStore();
    if (etag !== undefined) this.etags.rememberEtag({ resource: this.resource(), headers: { etag } });
    this.set({ status: "ready", issue, etag: etag ?? null, error: null });
  }

  load(): Promise<void> {
    return this.run();
  }

  /** Reads again; mutation flows call this after 409/428 or a successful mutation. */
  reload(): Promise<void> {
    return this.run();
  }

  dispose(): void {
    this.disposed = true;
    this.epoch++;
    this.listeners.clear();
  }

  private resource(): string {
    return `issue:${this.issueId}`;
  }

  private async run(): Promise<void> {
    if (this.disposed) return;
    const epoch = ++this.epoch;
    this.set({ ...this.state, status: "loading", error: null });
    let next: IssueDetailState;
    let etag: string | undefined;
    try {
      const frame = await this.api.shared.getIssue({ path: { projectId: this.projectId, issueId: this.issueId } });
      if ("error" in frame) {
        next = { status: "error", issue: null, etag: null, error: frame.error.code };
      } else if (frame.result.projectId !== this.projectId || frame.result.id !== this.issueId) {
        next = { status: "error", issue: null, etag: null, error: "INVALID_RESPONSE" };
      } else {
        etag = frame.etag;
        next = { status: "ready", issue: frame.result, etag: frame.etag ?? null, error: null };
      }
    } catch (e) {
      const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "UNKNOWN";
      next = { status: "error", issue: null, etag: null, error: code };
    }
    if (this.disposed || epoch !== this.epoch) return;
    // A fresh store per read so a failed or ETag-less reply never leaves a stale If-Match behind.
    this.etags = createEtagStore();
    if (etag !== undefined) this.etags.rememberEtag({ resource: this.resource(), headers: { etag } });
    this.set(next);
  }

  private set(next: IssueDetailState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}

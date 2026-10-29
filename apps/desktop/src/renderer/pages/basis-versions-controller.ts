import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";

/** Each item keeps its own `etag`, which approve needs. */
export type BasisVersionItem = BridgeResult<"shared.listBasisVersions">["items"][number];
export type BasisVersionsApi = { shared: Pick<BridgeApi["shared"], "listBasisVersions"> };

export const BASIS_PAGE_SIZE = 50;

export interface BasisVersionsPayload {
  path: { projectId: string };
  query: NonNullable<Parameters<BridgeApi["shared"]["listBasisVersions"]>[0]["query"]>;
}

/**
 * Basis version list for one project. Create a new controller when the project changes:
 * disposing the old one discards its late pages, and items whose projectId differs are dropped.
 */
export class BasisVersionsController {
  private readonly list: KeysetListController<BasisVersionItem, BasisVersionsPayload>;
  private readonly listeners = new Set<() => void>();
  private state: KeysetListState<BasisVersionItem>;

  constructor(api: BasisVersionsApi, private readonly projectId: string) {
    this.list = new KeysetListController<BasisVersionItem, BasisVersionsPayload>(
      async (payload): Promise<KeysetFrame<BasisVersionItem>> => {
        const frame = await api.shared.listBasisVersions(payload);
        if ("error" in frame) return frame;
        return {
          result: {
            items: frame.result.items.filter((b) => b.projectId === this.projectId),
            nextCursor: frame.result.nextCursor,
          },
        };
      },
      (cursor) => {
        const query: BasisVersionsPayload["query"] = { limit: BASIS_PAGE_SIZE };
        if (cursor !== null) query.cursor = cursor;
        return { path: { projectId: this.projectId }, query };
      },
    );
    this.state = this.list.getState();
    this.list.subscribe(() => this.publish());
  }

  getState = (): KeysetListState<BasisVersionItem> => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  load(): Promise<void> {
    return this.list.reload();
  }

  /** Restarts from the first page; also the explicit recovery after a rejected cursor (422). */
  reload(): Promise<void> {
    return this.list.reload();
  }

  loadMore(): Promise<void> {
    return this.list.loadMore();
  }

  /** For a version just proposed (#361) or approved (#362); ignores another project's item. */
  prepend(item: BasisVersionItem): void {
    if (item.projectId !== this.projectId) return;
    this.list.prepend(item);
  }

  dispose(): void {
    this.list.dispose();
    this.listeners.clear();
  }

  private publish(): void {
    this.state = this.list.getState();
    for (const l of this.listeners) l();
  }
}

import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { isInvalidCursorError, KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";
import { familyCatalogMessages } from "./family-catalog-messages.js";

export type FamilyItem = BridgeResult<"shared.listFamilies">["items"][number];
export type FamilyCatalogApi = Pick<BridgeApi["shared"], "listFamilies">;
type FamilyPayload = NonNullable<Parameters<FamilyCatalogApi["listFamilies"]>[0]>;

export const FAMILY_PAGE_SIZE = 50;
export const FAMILY_QUERY_MAX = 200;
export const INVALID_PAGE_CODE = "INVALID_PAGE";

export interface FamilyCatalogState {
  list: KeysetListState<FamilyItem>;
  q: string;
  /** Localized field error for `q`, or null. */
  queryError: string | null;
  /** Localized text for the last failed request, or null. */
  errorMessage: string | null;
  /** True when the list needs an explicit Reload (rejected cursor or invalid page). */
  needsReload: boolean;
}

export function familyErrorMessage(code: string): string {
  const m = familyCatalogMessages;
  if (isInvalidCursorError(code)) return m.invalidCursor;
  if (code === INVALID_PAGE_CODE) return m.invalidPage;
  return m.failed;
}

/** Tenant-scoped family catalog: read-only keyset list with a trimmed search `q`. */
export class FamilyCatalogController {
  private q = "";
  private queryError: string | null = null;
  private list: KeysetListController<FamilyItem, FamilyPayload>;
  private unsubscribe: () => void;
  private readonly listeners = new Set<() => void>();
  private snapshot: FamilyCatalogState;

  constructor(private readonly api: FamilyCatalogApi) {
    this.list = this.createList();
    this.unsubscribe = this.list.subscribe(() => this.publish());
    this.snapshot = this.build();
  }

  getState = (): FamilyCatalogState => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** A fresh request lifecycle for each effect setup, including StrictMode replay. */
  start(): Promise<void> {
    this.resetList();
    return this.reload();
  }

  /** Loads the first page; also the explicit recovery after a rejected cursor or invalid page. */
  reload(): Promise<void> {
    return this.apply();
  }

  loadMore(): Promise<void> {
    if (this.queryError !== null) return Promise.resolve();
    return this.list.loadMore();
  }

  /** Replaces the search; replies of the previous search are discarded. */
  setSearch(q: string): Promise<void> {
    this.q = q;
    return this.apply();
  }

  dispose(): void {
    this.unsubscribe();
    this.list.dispose();
    this.listeners.clear();
  }

  private trimmed(): string {
    return this.q.trim();
  }

  private apply(): Promise<void> {
    this.queryError = this.trimmed().length > FAMILY_QUERY_MAX ? familyCatalogMessages.queryTooLong : null;
    if (this.queryError !== null) {
      // Nothing is sent; a fresh list invalidates any in-flight reply.
      this.resetList();
      return Promise.resolve();
    }
    this.publish();
    return this.list.reload();
  }

  private resetList(): void {
    this.unsubscribe();
    this.list.dispose();
    this.list = this.createList();
    this.unsubscribe = this.list.subscribe(() => this.publish());
    this.publish();
  }

  private createList(): KeysetListController<FamilyItem, FamilyPayload> {
    return new KeysetListController<FamilyItem, FamilyPayload>(
      async (payload): Promise<KeysetFrame<FamilyItem>> => {
        const frame = await this.api.listFamilies(payload);
        if ("error" in frame) {
          // 422 means the cursor was rejected whatever the code says; surface it as such.
          return frame.statusCode === 422 ? { statusCode: 422, error: { ...frame.error, code: "INVALID_CURSOR" } } : frame;
        }
        const page: { items?: unknown; nextCursor?: unknown } | undefined = frame.result;
        if (!page || !Array.isArray(page.items) || (page.nextCursor !== null && typeof page.nextCursor !== "string")) {
          return { error: { code: INVALID_PAGE_CODE } };
        }
        return { result: frame.result };
      },
      (cursor) => {
        const q = this.trimmed();
        return { query: { limit: FAMILY_PAGE_SIZE, ...(q === "" ? {} : { q }), ...(cursor === null ? {} : { cursor }) } };
      },
    );
  }

  private build(): FamilyCatalogState {
    const list = this.list.getState();
    return {
      list,
      q: this.q,
      queryError: this.queryError,
      errorMessage: list.error === null ? null : familyErrorMessage(list.error),
      needsReload: list.error !== null && (isInvalidCursorError(list.error) || list.error === INVALID_PAGE_CODE),
    };
  }

  private publish(): void {
    this.snapshot = this.build();
    for (const l of this.listeners) l();
  }
}

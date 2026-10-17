export const SORT_FIELDS = ["rowId", "category", "quantityKind", "unit", "roundedQuantity"] as const;
export type SortField = (typeof SORT_FIELDS)[number];
export type SortDirection = "ASC" | "DESC";
export type QtoUnit = "m" | "m2" | "m3" | "ea";
export type QtoCompleteness = "COMPLETE" | "PARTIAL" | "UNRESOLVED";

export const MIN_LIMIT = 1;
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 50;

export interface TableSort {
  readonly field: SortField;
  readonly direction: SortDirection;
}

export interface TableFilters {
  readonly category?: string;
  readonly unit?: QtoUnit;
  readonly completeness?: QtoCompleteness;
}

/** Immutable table state mapped 1:1 onto the listQtoRows query parameters. */
export interface TableQueryState {
  /** Opaque keyset cursor from the previous response's nextCursor; null is the first page. */
  readonly cursor: string | null;
  readonly limit: number;
  readonly sort: TableSort | null;
  readonly filters: TableFilters;
}

/** The `query` part of a listQtoRows request. */
export interface ListQtoRowsQuery {
  cursor?: string;
  limit: number;
  sort?: SortField;
  direction?: SortDirection;
  category?: string;
  unit?: QtoUnit;
  completeness?: QtoCompleteness;
}

export function initialTableState(limit: number = DEFAULT_LIMIT): TableQueryState {
  return { cursor: null, limit: clampLimit(limit), sort: null, filters: {} };
}

function clampLimit(limit: number): number {
  if (Number.isNaN(limit)) return MIN_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.trunc(limit)));
}

/** Throws RangeError for a field outside the contract's sort allowlist. */
export function setSort(
  state: TableQueryState,
  field: SortField,
  direction: SortDirection = "ASC",
): TableQueryState {
  if (!(SORT_FIELDS as readonly string[]).includes(field)) {
    throw new RangeError(`sort field not allowed: ${String(field)}`);
  }
  return { ...state, cursor: null, sort: { field, direction } };
}

/** An empty value clears the filter: the contract rejects an empty category (minLength 1). */
export function setFilter<K extends keyof TableFilters>(
  state: TableQueryState,
  key: K,
  value: NonNullable<TableFilters[K]>,
): TableQueryState {
  if (value === "") return clearFilter(state, key);
  return { ...state, cursor: null, filters: { ...state.filters, [key]: value } };
}

export function clearFilter(state: TableQueryState, key: keyof TableFilters): TableQueryState {
  const { [key]: _removed, ...rest } = state.filters;
  return { ...state, cursor: null, filters: rest };
}

/** Advances using the last response's nextCursor; a null nextCursor means no more pages, so state is unchanged. */
export function nextPage(state: TableQueryState, nextCursor: string | null): TableQueryState {
  if (nextCursor === null) return state;
  return { ...state, cursor: nextCursor };
}

/** Changing the limit restarts from the first page. */
export function setPageSize(state: TableQueryState, limit: number): TableQueryState {
  return { ...state, cursor: null, limit: clampLimit(limit) };
}

export function toListQtoRowsQuery(state: TableQueryState): ListQtoRowsQuery {
  const query: ListQtoRowsQuery = { limit: state.limit, ...state.filters };
  if (state.cursor !== null) query.cursor = state.cursor;
  if (state.sort) {
    query.sort = state.sort.field;
    query.direction = state.sort.direction;
  }
  return query;
}

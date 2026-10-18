export const MIN_LIMIT = 1;
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 50;
export const MAX_QUERY_LENGTH = 200;

export interface ProjectFilters {
  readonly q?: string;
  readonly status?: string;
  readonly discipline?: string;
  readonly phase?: string;
  readonly memberOnly?: boolean;
}

export type ProjectFilterKey = keyof ProjectFilters;

/** Immutable list view state; no page index or total count (cursor pagination only). */
export interface ProjectListState {
  /** Opaque cursor from the previous response's nextCursor; null is the first page. */
  readonly cursor: string | null;
  readonly limit: number;
  readonly filters: ProjectFilters;
}

export interface ListProjectsQuery {
  cursor?: string;
  limit: number;
  q?: string;
  status?: string;
  discipline?: string;
  phase?: string;
  memberOnly?: boolean;
}

export interface ListProjectsPayload {
  query: ListProjectsQuery;
}

export interface ProjectListFieldError {
  path: string;
  code: string;
}

export function initialProjectListState(): ProjectListState {
  return { cursor: null, limit: DEFAULT_LIMIT, filters: {} };
}

/** Same as table-core: out-of-range limits are clamped to [1, 100]; NaN becomes 1. */
function clampLimit(limit: number): number {
  if (Number.isNaN(limit)) return MIN_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.trunc(limit)));
}

/**
 * Changing any filter drops the cursor (cursors are bound to the filter).
 * Empty strings (after trimming for `q`) and `false`/undefined clear the filter.
 * An over-long `q` is kept so toListProjectsPayload can report it; it is never truncated.
 */
export function setProjectFilter<K extends ProjectFilterKey>(
  state: ProjectListState,
  key: K,
  value: ProjectFilters[K],
): ProjectListState {
  const { [key]: _removed, ...rest } = state.filters;
  const normalized = key === "q" && typeof value === "string" ? value.trim() : value;
  const filters: ProjectFilters =
    normalized === undefined || normalized === "" || normalized === false
      ? rest
      : { ...rest, [key]: normalized };
  return { ...state, cursor: null, filters };
}

/** A null nextCursor marks the end: state is unchanged and never wraps to the first page. */
export function nextProjectPage(state: ProjectListState, nextCursor: string | null): ProjectListState {
  if (nextCursor === null || nextCursor === "") return state;
  return { ...state, cursor: nextCursor };
}

export function setProjectPageSize(state: ProjectListState, limit: number): ProjectListState {
  return { ...state, cursor: null, limit: clampLimit(limit) };
}

export function validateProjectListState(state: ProjectListState): ProjectListFieldError[] {
  const q = state.filters.q;
  if (q !== undefined && [...q].length > MAX_QUERY_LENGTH) return [{ path: "/query/q", code: "maxLength" }];
  return [];
}

export class ProjectListValidationError extends RangeError {
  constructor(readonly errors: ProjectListFieldError[]) {
    super("INVALID_PROJECT_LIST_QUERY");
    this.name = "ProjectListValidationError";
  }
}

/**
 * Builds the shared.listProjects payload; throws ProjectListValidationError for an
 * over-long query. validateProjectListState exposes the same field errors for forms.
 */
export function toListProjectsPayload(state: ProjectListState): ListProjectsPayload {
  const errors = validateProjectListState(state);
  if (errors.length > 0) throw new ProjectListValidationError(errors);
  const query: ListProjectsQuery = { limit: state.limit };
  if (state.cursor !== null) query.cursor = state.cursor;
  const { q, status, discipline, phase, memberOnly } = state.filters;
  if (q) query.q = q;
  if (status) query.status = status;
  if (discipline) query.discipline = discipline;
  if (phase) query.phase = phase;
  if (memberOnly !== undefined) query.memberOnly = memberOnly;
  return { query };
}

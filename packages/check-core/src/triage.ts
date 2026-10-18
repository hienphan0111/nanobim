export const FINDING_STATUSES = ["PASS", "FAIL", "NOT_APPLICABLE", "NOT_EVALUATED"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];
export const FINDING_SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const MIN_LIMIT = 1;
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 50;
export const MAX_SEARCH_LENGTH = 200;

/** The subset of the finding schema the triage logic reads. */
export interface Finding {
  readonly id: string;
  readonly runId: string;
  readonly ruleVersionId: string;
  readonly status: FindingStatus;
  readonly severity: FindingSeverity;
  readonly evidenceRevisionIds: readonly string[];
  readonly issueId: string | null;
}

/**
 * Immutable results-table state. Only dimensions that listFindings supports
 * server-side are first-class; severity/rule/level filters are requested via
 * `unsupported` so they fail loudly instead of filtering one page client-side.
 */
export interface FindingsTableState {
  /** Opaque keyset cursor from the previous response's nextCursor; null is the first page. */
  readonly cursor: string | null;
  readonly limit: number;
  readonly q?: string;
  readonly status?: FindingStatus;
  readonly discipline?: string;
  readonly severities?: readonly FindingSeverity[];
  readonly ruleVersionIds?: readonly string[];
  readonly levels?: readonly string[];
}

/** The `query` part of a listFindings request (projectId/runId are path params). */
export interface ListFindingsQuery {
  cursor?: string;
  limit: number;
  q?: string;
  status?: FindingStatus;
  discipline?: string;
}

export type UnsupportedFilter = "severities" | "ruleVersionIds" | "levels";

export type BuildFindingsQueryResult =
  | { readonly ok: true; readonly query: ListFindingsQuery }
  | {
      readonly ok: false;
      readonly code: "FILTER_NOT_SUPPORTED";
      readonly unsupported: readonly UnsupportedFilter[];
    };

export function initialFindingsState(limit: number = DEFAULT_LIMIT): FindingsTableState {
  return { cursor: null, limit: clampLimit(limit) };
}

function clampLimit(limit: number): number {
  if (Number.isNaN(limit)) return MIN_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.trunc(limit)));
}

/** Any filter change restarts from the first page; empty values clear the filter. */
export function setFindingsFilter(
  state: FindingsTableState,
  patch: Partial<Omit<FindingsTableState, "cursor" | "limit">>,
): FindingsTableState {
  return { ...state, ...patch, cursor: null };
}

export function nextFindingsPage(state: FindingsTableState, nextCursor: string | null): FindingsTableState {
  if (nextCursor === null) return state;
  return { ...state, cursor: nextCursor };
}

export function setFindingsPageSize(state: FindingsTableState, limit: number): FindingsTableState {
  return { ...state, cursor: null, limit: clampLimit(limit) };
}

/**
 * Maps table state onto listFindings parameters only. Severity, rule and level
 * filters are not in the contract yet (W2-MODEL-04-C), so requesting them is an error.
 */
export function buildFindingsQuery(state: FindingsTableState): BuildFindingsQueryResult {
  const unsupported: UnsupportedFilter[] = [];
  if (state.severities && state.severities.length > 0) unsupported.push("severities");
  if (state.ruleVersionIds && state.ruleVersionIds.length > 0) unsupported.push("ruleVersionIds");
  if (state.levels && state.levels.length > 0) unsupported.push("levels");
  if (unsupported.length > 0) return { ok: false, code: "FILTER_NOT_SUPPORTED", unsupported };

  const query: ListFindingsQuery = { limit: clampLimit(state.limit) };
  if (state.cursor !== null) query.cursor = state.cursor;
  const q = state.q?.slice(0, MAX_SEARCH_LENGTH);
  if (q) query.q = q;
  if (state.status) query.status = state.status;
  if (state.discipline) query.discipline = state.discipline;
  return { ok: true, query };
}

const SEVERITY_RANK: Record<FindingSeverity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

/** Severity (CRITICAL first) then id; returns a new array and does not mutate. */
export function sortFindings<T extends Pick<Finding, "id" | "severity">>(findings: readonly T[]): T[] {
  return findings
    .map((finding, index) => ({ finding, index }))
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity] ||
        compareIds(a.finding.id, b.finding.id) ||
        a.index - b.index,
    )
    .map(({ finding }) => finding);
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface PartialFindingsSummary {
  /** Counts cover only the supplied page, never the whole run. */
  readonly scope: "CURRENT_PAGE";
  readonly total: number;
  readonly byStatus: Readonly<Record<FindingStatus, number>>;
  readonly bySeverity: Readonly<Record<FindingSeverity, number>>;
}

export function summarizeFindings(page: readonly Pick<Finding, "status" | "severity">[]): PartialFindingsSummary {
  const byStatus = { PASS: 0, FAIL: 0, NOT_APPLICABLE: 0, NOT_EVALUATED: 0 };
  const bySeverity = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
  for (const f of page) {
    byStatus[f.status] += 1;
    bySeverity[f.severity] += 1;
  }
  return { scope: "CURRENT_PAGE", total: page.length, byStatus, bySeverity };
}

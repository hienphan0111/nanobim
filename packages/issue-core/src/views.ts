import type { BridgeCommandPayload } from "@mach-bim/contracts/src/generated/bridge-registry.js";

export type IssueView = "ALL" | "MINE" | "CREATED" | "AWAITING_MY_REVIEW";

export type IssueStatus = string;

export type IssueFilters = Readonly<Pick<
  NonNullable<BridgeCommandPayload<"shared.listIssues">["query"]>,
  "q" | "status" | "discipline" | "assigneeId" | "severity" | "overdue" | "sourceRevisionId" | "sourceKind" | "open"
>>;

/** Full `listIssues` query, including the view-derived `createdBy` / `awaitingMyReview` and paging. */
type ListIssuesQuery = NonNullable<BridgeCommandPayload<"shared.listIssues">["query"]>;

/** Parameters accepted by the `listIssues` contract. */
export type ListIssuesParams = IssueFilters & Readonly<Pick<ListIssuesQuery, "createdBy" | "awaitingMyReview">>;

export const MAX_SEARCH_LENGTH = 200;

export type IssueQueryResult =
  | { readonly ok: true; readonly query: ListIssuesParams }
  | { readonly ok: false; readonly code: "VIEW_NOT_SUPPORTED" | "SEARCH_TOO_LONG" | "VIEW_CONFLICT" };

/**
 * Builds the single query used by both list and board. Only views that map to
 * existing server parameters are supported; the view's base constraint always
 * wins over user-supplied filters.
 */
export function buildIssueQuery(
  view: IssueView,
  filters: IssueFilters,
  ctx: { readonly userId?: string | null },
): IssueQueryResult {
  const userId = ctx.userId;
  if ((view === "CREATED" || view === "AWAITING_MY_REVIEW") && !userId) {
    return { ok: false, code: "VIEW_NOT_SUPPORTED" };
  }
  const query: { -readonly [K in keyof ListIssuesParams]: ListIssuesParams[K] } = {};
  if (typeof filters.q === "string") {
    const q = filters.q.trim();
    if (q.length > MAX_SEARCH_LENGTH) return { ok: false, code: "SEARCH_TOO_LONG" };
    if (q.length > 0) query.q = q;
  }
  if (filters.status !== undefined) query.status = filters.status;
  if (filters.discipline !== undefined) query.discipline = filters.discipline;
  if (filters.severity !== undefined) query.severity = filters.severity;
  if (filters.overdue !== undefined) query.overdue = filters.overdue;
  if (filters.sourceRevisionId !== undefined) query.sourceRevisionId = filters.sourceRevisionId;
  if (filters.sourceKind !== undefined) query.sourceKind = filters.sourceKind;
  if (filters.open !== undefined) query.open = filters.open;
  if (view === "MINE") {
    if (!userId) return { ok: false, code: "VIEW_NOT_SUPPORTED" };
    if (filters.assigneeId !== undefined && filters.assigneeId !== userId) {
      return { ok: false, code: "VIEW_CONFLICT" };
    }
    query.assigneeId = userId;
  } else if (filters.assigneeId !== undefined) {
    query.assigneeId = filters.assigneeId;
  }
  if (view === "CREATED" && userId) query.createdBy = userId;
  if (view === "AWAITING_MY_REVIEW") query.awaitingMyReview = true;
  return { ok: true, query };
}

/** Query accepted by `assets.exportIssues`: the list query without paging. */
export type ExportIssuesQuery = BridgeCommandPayload<"assets.exportIssues">["query"];

/** Strips `cursor`/`limit` so a list query can be passed to `assets.exportIssues`. */
export function toExportQuery(query: ListIssuesQuery): ExportIssuesQuery {
  const { cursor: _cursor, limit: _limit, ...rest } = query;
  return rest;
}

/** Query accepted by `getIssueCounts`. */
export type IssueCountsQuery = Readonly<NonNullable<BridgeCommandPayload<"shared.getIssueCounts">["query"]>>;

/**
 * Query for `getIssueCounts`, taken from the list filters. The counts are fixed
 * aggregates, so the contract accepts only `sourceKind` and `open`; the other
 * filters and the view are not sent.
 */
export function buildIssueCountsQuery(filters: IssueFilters): IssueCountsQuery {
  return {
    ...(filters.sourceKind !== undefined ? { sourceKind: filters.sourceKind } : {}),
    ...(filters.open !== undefined ? { open: filters.open } : {}),
  };
}

/** Board columns, in the status order of the PRD issue-state diagram (05-issue-state.svg). */
export const BOARD_STATUS_ORDER = [
  "OPEN",
  "TRIAGED",
  "IN_PROGRESS",
  "RESOLVED_PENDING_CHECK",
  "REOPENED",
  "CLOSED",
] as const;

export type BoardStatus = (typeof BOARD_STATUS_ORDER)[number];

export type BoardColumnQueryResult = IssueQueryResult | { readonly ok: true; readonly empty: true };

/**
 * List query for one board column: the shared list query plus that column's
 * status. Filters that exclude the column yield `{ ok: true, empty: true }`
 * so the caller issues no request.
 */
export function buildBoardColumnQuery(
  filters: IssueFilters,
  view: IssueView,
  status: BoardStatus,
  ctx: { readonly userId?: string | null } = {},
): BoardColumnQueryResult {
  if (filters.status !== undefined && filters.status !== status) return { ok: true, empty: true };
  if (filters.open !== undefined && filters.open !== (status !== "CLOSED")) return { ok: true, empty: true };
  return buildIssueQuery(view, { ...filters, status }, ctx);
}

export interface OverdueIssue {
  readonly status: IssueStatus;
  /** Date-only deadline, `YYYY-MM-DD`. */
  readonly dueDate: string | null | undefined;
}

/** Display-only. Compares the date-only deadline with today's date in the project's IANA timezone. */
export function isOverdue(issue: OverdueIssue, now: Date, projectTimeZone: string): boolean {
  if (issue.status === "CLOSED" || !issue.dueDate) return false;
  const due = /^\d{4}-\d{2}-\d{2}/.exec(issue.dueDate)?.[0];
  if (!due) return false;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: projectTimeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
  } catch {
    // Invalid IANA zone (RangeError): display-only, so never overdue.
    return false;
  }
  // Locale date order and separators can vary with the runtime's ICU data.
  const today = ["year", "month", "day"]
    .map((type) => parts.find((part) => part.type === type)?.value)
    .join("-");
  return due < today;
}

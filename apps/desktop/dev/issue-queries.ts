import { isOverdue } from "@mach-bim/issue-core";
import { ISSUE_STATUSES } from "./fixtures.js";
import type { MockIssueRecord } from "./fixtures.js";

export type IssueQuery = Record<string, string | number | boolean | undefined>;

export interface IssueQueryError {
  path: string;
  message: string;
}

/** The backend's list validation: `status` is one enum value, `discipline` is not a list filter. */
export function validateIssueQuery(query: IssueQuery): IssueQueryError[] {
  const errors: IssueQueryError[] = [];
  const status = query["status"];
  if (status !== undefined && status !== "" && !(ISSUE_STATUSES as readonly string[]).includes(String(status))) {
    errors.push({ path: "/query/status", message: "status must be a single issue status" });
  }
  const sourceKind = query["sourceKind"];
  if (sourceKind !== undefined && sourceKind !== "" && !["MODEL", "DOCUMENT", "GENERAL"].includes(String(sourceKind))) {
    errors.push({ path: "/query/sourceKind", message: "sourceKind must be MODEL, DOCUMENT or GENERAL" });
  }
  const open = query["open"];
  if (open !== undefined && typeof open !== "boolean") {
    errors.push({ path: "/query/open", message: "open must be a boolean" });
  }
  // Like the backend, an empty discipline is treated as absent.
  if (query["discipline"] !== undefined && query["discipline"] !== "") {
    errors.push({ path: "/query/discipline", message: "discipline is not a supported filter" });
  }
  return errors;
}

/** True for a real calendar date `YYYY-MM-DD` (rejects e.g. 2026-02-30, which `Date.parse` rolls over). */
export const isCalendarDate = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

/** Who is asking: the filters "mine" and "awaiting my review" depend on it. */
export interface IssueViewer {
  userId: string;
  /** The viewer holds `issue.verify` in the project. */
  canVerify: boolean;
}

export const isAwaitingMyReview = (r: MockIssueRecord, viewer: IssueViewer): boolean =>
  viewer.canVerify && r.issue.status === "RESOLVED_PENDING_CHECK" && r.issue.assigneeId !== viewer.userId;

export const isOpenIssue = (r: MockIssueRecord): boolean => r.issue.status !== "CLOSED";

export const isAssignedToMe = (r: MockIssueRecord, viewer: IssueViewer): boolean => isOpenIssue(r) && r.issue.assigneeId === viewer.userId;

export const isOverdueRecord = (r: MockIssueRecord, now: Date, timeZone: string): boolean => isOverdue({ status: r.issue.status, dueDate: r.issue.dueDate }, now, timeZone);

/** The backend's `ISS-<n>` code query: the whole text (any case) names one number. */
const CODE_QUERY = /^ISS-(\d{1,9})$/i;

/** Title contains `q`, or `q` is an issue code (any case) naming exactly this issue. */
const matchesText = (q: unknown, r: MockIssueRecord): boolean => {
  if (typeof q !== "string" || q === "") return true;
  if (r.issue.title.toLowerCase().includes(q.toLowerCase())) return true;
  const code = CODE_QUERY.exec(q.trim());
  return code !== null && r.issue.code.toLowerCase() === `iss-${Number(code[1])}`;
};

/** `sourceKind` and `open`: the two filters list, counts and export all share. */
export const matchesSharedFilters = (r: MockIssueRecord, query: IssueQuery): boolean =>
  (!query["sourceKind"] || r.issue.source.kind === query["sourceKind"]) &&
  (query["open"] === undefined || isOpenIssue(r) === query["open"]);

/** Filters shared by listIssues and the CSV export. Assumes a query that passed `validateIssueQuery`. */
export function matchesIssueQuery(r: MockIssueRecord, query: IssueQuery, now: Date, timeZone: string, viewer: IssueViewer): boolean {
  return (
    matchesText(query["q"], r) &&
    matchesSharedFilters(r, query) &&
    (!query["status"] || r.issue.status === query["status"]) &&
    (!query["assigneeId"] || r.issue.assigneeId === query["assigneeId"]) &&
    (!query["severity"] || r.issue.severity === query["severity"]) &&
    (query["overdue"] === undefined || isOverdueRecord(r, now, timeZone) === query["overdue"]) &&
    (!query["createdBy"] || r.issue.createdBy === query["createdBy"]) &&
    (query["awaitingMyReview"] === undefined || isAwaitingMyReview(r, viewer) === query["awaitingMyReview"])
  );
}

export function countIssues(records: readonly MockIssueRecord[], query: IssueQuery, now: Date, timeZone: string, viewer: IssueViewer) {
  const rows = records.filter((r) => matchesSharedFilters(r, query));
  return {
    open: rows.filter(isOpenIssue).length,
    assignedToMe: rows.filter((r) => isAssignedToMe(r, viewer)).length,
    awaitingMyReview: rows.filter((r) => isAwaitingMyReview(r, viewer)).length,
    overdue: rows.filter((r) => isOverdueRecord(r, now, timeZone)).length,
    asOf: now.toISOString(),
  };
}

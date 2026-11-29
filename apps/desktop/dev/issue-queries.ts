import { isOverdue } from "@mach-bim/issue-core";
import { ISSUE_STATUSES, MOCK_USER_ID } from "./fixtures.js";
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
  // Like the backend, an empty discipline is treated as absent.
  if (query["discipline"] !== undefined && query["discipline"] !== "") {
    errors.push({ path: "/query/discipline", message: "discipline is not a supported filter" });
  }
  return errors;
}

/** True for a real calendar date `YYYY-MM-DD` (rejects e.g. 2026-02-30, which `Date.parse` rolls over). */
export const isCalendarDate = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

/** The mock user holds `issue.verify`. */
export const isAwaitingMyReview = (r: MockIssueRecord): boolean =>
  r.issue.status === "RESOLVED_PENDING_CHECK" && r.issue.assigneeId !== MOCK_USER_ID;

export const isOpenIssue = (r: MockIssueRecord): boolean => r.issue.status !== "CLOSED";

export const isAssignedToMe = (r: MockIssueRecord): boolean => isOpenIssue(r) && r.issue.assigneeId === MOCK_USER_ID;

export const isOverdueRecord = (r: MockIssueRecord, now: Date, timeZone: string): boolean => isOverdue({ status: r.issue.status, dueDate: r.issue.dueDate }, now, timeZone);

const matchesText = (q: unknown, title: string): boolean =>
  typeof q !== "string" || q === "" || title.toLowerCase().includes(q.toLowerCase());

/** Filters shared by listIssues and the CSV export. Assumes a query that passed `validateIssueQuery`. */
export function matchesIssueQuery(r: MockIssueRecord, query: IssueQuery, now: Date, timeZone: string): boolean {
  return (
    matchesText(query["q"], r.issue.title) &&
    (!query["status"] || r.issue.status === query["status"]) &&
    (!query["assigneeId"] || r.issue.assigneeId === query["assigneeId"]) &&
    (!query["severity"] || r.issue.severity === query["severity"]) &&
    (query["overdue"] === undefined || isOverdueRecord(r, now, timeZone) === query["overdue"]) &&
    (!query["createdBy"] || r.issue.createdBy === query["createdBy"]) &&
    (query["awaitingMyReview"] === undefined || isAwaitingMyReview(r) === query["awaitingMyReview"])
  );
}

export function countIssues(records: readonly MockIssueRecord[], now: Date, timeZone: string) {
  return {
    open: records.filter(isOpenIssue).length,
    assignedToMe: records.filter(isAssignedToMe).length,
    awaitingMyReview: records.filter(isAwaitingMyReview).length,
    overdue: records.filter((r) => isOverdueRecord(r, now, timeZone)).length,
    asOf: now.toISOString(),
  };
}

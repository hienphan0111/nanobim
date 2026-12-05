import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BOARD_STATUS_ORDER, isOverdue, type IssueFilters, type IssueView } from "@mach-bim/issue-core";
import "./issue-board.css";
import { Icon } from "../ui/icons.js";
import { Badge, Notice, PersonName } from "../ui/components.js";
import { desktopMessages } from "../messages.js";
import { isInvalidCursorError } from "../keyset-list.js";
import type { MemberDirectory } from "./member-directory.js";
import type { IssueItem } from "./issue-list-controller.js";
import { BoardThumbnails, IssueBoardController, type IssueBoardApi, type ThumbnailState } from "./issue-board-controller.js";
import { formatDueDate, SEVERITY_TONES, severityLabel, sourceLabel, statusLabel } from "./issue-list.js";

const m = desktopMessages.issueList;

/** A card that has been out of view this long releases its thumbnail. */
export const THUMBNAIL_RELEASE_MS = 30_000;

export interface VisibilityEntry {
  readonly target: Element;
  readonly isIntersecting: boolean;
}
export interface VisibilityObserver {
  observe(target: Element): void;
  unobserve(target: Element): void;
  disconnect(): void;
}
export type VisibilityObserverFactory = (callback: (entries: readonly VisibilityEntry[]) => void) => VisibilityObserver;

export const defaultObserverFactory: VisibilityObserverFactory | undefined =
  typeof IntersectionObserver === "undefined"
    ? undefined
    : (callback) => new IntersectionObserver((entries) => callback(entries));

interface IssueBoardProps {
  api: IssueBoardApi;
  projectId: string;
  userId: string | null;
  view: IssueView;
  filters: IssueFilters;
  timezone: string;
  directory: MemberDirectory;
  onOpen: (issueId: string) => void;
  createObserver?: VisibilityObserverFactory | undefined;
}

export function IssueBoard(props: IssueBoardProps) {
  const { api, projectId, userId } = props;
  const [session, setSession] = useState<{ controller: IssueBoardController; thumbs: BoardThumbnails } | null>(null);
  useEffect(() => {
    // Created in the effect so StrictMode's setup replay gets fresh, undisposed controllers.
    const next = { controller: new IssueBoardController(api, projectId, userId), thumbs: new BoardThumbnails(api) };
    setSession(next);
    return () => {
      next.controller.dispose();
      next.thumbs.dispose();
    };
  }, [api, projectId, userId]);
  return session === null ? null : <IssueBoardColumns {...props} controller={session.controller} thumbs={session.thumbs} />;
}

function IssueBoardColumns({ view, filters, timezone, directory, onOpen, createObserver = defaultObserverFactory, controller, thumbs }: IssueBoardProps & {
  controller: IssueBoardController;
  thumbs: BoardThumbnails;
}) {
  // Same view and filters as the list; any change reloads every column.
  const filtersKey = JSON.stringify([view, filters]);
  useEffect(() => {
    void controller.load(view, filters);
    // filtersKey stands for view and filters
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, filtersKey]);
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const thumbStates = useSyncExternalStore(thumbs.subscribe, thumbs.getState, thumbs.getState);
  useSyncExternalStore(directory.subscribe, directory.getState, directory.getState);

  const cardsRef = useRef(new Map<Element, IssueItem>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const observerRef = useRef<VisibilityObserver | null>(null);
  useEffect(() => {
    const pending = timers.current;
    const observer = createObserver?.((entries) => {
      for (const entry of entries) {
        const issue = cardsRef.current.get(entry.target);
        if (issue === undefined) continue;
        const timer = pending.get(issue.id);
        if (entry.isIntersecting) {
          if (timer !== undefined) {
            clearTimeout(timer);
            pending.delete(issue.id);
          }
          thumbs.request(issue);
        } else if (timer === undefined) {
          pending.set(issue.id, setTimeout(() => {
            pending.delete(issue.id);
            thumbs.release(issue.id);
          }, THUMBNAIL_RELEASE_MS));
        }
      }
    });
    observerRef.current = observer ?? null;
    for (const target of cardsRef.current.keys()) observer?.observe(target);
    return () => {
      observer?.disconnect();
      observerRef.current = null;
      for (const t of pending.values()) clearTimeout(t);
      pending.clear();
    };
  }, [createObserver, thumbs]);

  // Stable across renders so cards are not unobserved and re-observed on every state change.
  const register = useCallback((el: HTMLElement | null, issue: IssueItem): (() => void) | undefined => {
    if (el === null) return undefined;
    const cards = cardsRef.current;
    cards.set(el, issue);
    observerRef.current?.observe(el);
    return () => {
      cards.delete(el);
      observerRef.current?.unobserve(el);
    };
  }, []);

  const now = new Date();
  return (
    <div className="issue-board" role="group" aria-label={m.modeBoard}>
      {BOARD_STATUS_ORDER.map((status) => {
        const column = state.columns.find((c) => c.status === status)!;
        return (
          <section key={status} className="issue-board-column" aria-label={statusLabel(status)} data-status={status}>
            <h3>{statusLabel(status)}</h3>
            {column.error !== null && (
              <Notice tone="red">
                {m.loadFailed} ({column.error})
                {isInvalidCursorError(column.error) && (
                  <>
                    {" "}
                    <button type="button" className="button ghost small" onClick={() => void controller.load(view, filters)}>{m.reload}</button>
                  </>
                )}
              </Notice>
            )}
            {!column.loading && column.error === null && column.items.length === 0 && <p className="note">{m.boardColumnEmpty}</p>}
            {column.items.map((issue) => (
              <BoardCard
                key={issue.id}
                issue={issue}
                timezone={timezone}
                now={now}
                directory={directory}
                thumb={thumbStates.get(issue.id)}
                register={register}
                onOpen={onOpen}
              />
            ))}
            {column.loading && <p className="note">{desktopMessages.loading}</p>}
            {column.notice !== null && <p className="note">{column.notice}</p>}
            {column.nextCursor !== null && !column.capped && (
              <button type="button" className="button small" disabled={column.loading} onClick={() => void controller.loadMore(status)}>
                {m.loadMore}
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}

function BoardCard({ issue, timezone, now, directory, thumb, register, onOpen }: {
  issue: IssueItem;
  timezone: string;
  now: Date;
  directory: MemberDirectory;
  thumb: ThumbnailState | undefined;
  register: (el: HTMLElement | null, issue: IssueItem) => (() => void) | undefined;
  onOpen: (issueId: string) => void;
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => register(ref.current, issue), [register, issue]);
  const overdue = isOverdue({ status: issue.status, dueDate: issue.dueDate }, now, timezone);
  return (
    <button ref={ref} type="button" data-issue-id={issue.id} className={overdue ? "issue-board-card overdue" : "issue-board-card"} onClick={() => onOpen(issue.id)}>
      <span className="issue-board-code">{issue.code}</span>
      <span className="issue-board-title">{issue.title}</span>
      {thumb?.kind === "ready" && <img className="issue-board-thumb" src={thumb.url} alt={m.boardThumbnailAlt} />}
      <span className="issue-board-meta">
        {issue.severity !== undefined && <Badge tone={SEVERITY_TONES[issue.severity] ?? "gray"}>{severityLabel(issue.severity)}</Badge>}
        <PersonName {...directory.label(issue.assigneeId)} />
        <span>{sourceLabel(issue.source.kind)}</span>
      </span>
      <span className="issue-board-meta issue-board-due">
        {issue.dueDate ? formatDueDate(issue.dueDate) : m.noValue}
        {overdue && <span className="overdue-mark"><Icon name="alert" />{m.overdueMark}</span>}
      </span>
    </button>
  );
}

import { useSyncExternalStore } from "react";
import type { IssueCommentController } from "./issue-comment-controller.js";
import { Notice, PersonName } from "../ui/components.js";
import { formatCreatedAt } from "./issue-list.js";
import { issueCommentMessages as m } from "./issue-comment-messages.js";

export function IssueCommentForm({
  controller,
  canSubmit,
  blocked = false,
  timezone,
  person,
}: {
  controller: IssueCommentController;
  /** False while the detail is loading or its last read carried no ETag. */
  canSubmit: boolean;
  /** Offline decision for ISSUE_MUTATION is "not allowed". */
  blocked?: boolean;
  /** Project timezone for comment times; the ISO instant is shown when absent. */
  timezone?: string;
  /** Resolves an author id to a display label; the raw id is shown when absent. */
  person?: (userId: string) => { text: string; title?: string };
}) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  return (
    <section aria-label={m.title} className="issue-section">
      <h3>{m.title}</h3>
      <form
        aria-label={m.text}
        onSubmit={(e) => {
          e.preventDefault();
          void controller.submit();
        }}
      >
        <label className="field">
          {m.text}
          <textarea value={s.text} disabled={s.submitting} onChange={(e) => controller.edit(e.target.value)} />
        </label>
        {s.textInvalid && <Notice tone="red">{m.text}: {m.textInvalid}</Notice>}
        {blocked && <Notice tone="amber">{m.offline}</Notice>}
        <button type="submit" className="button primary" disabled={s.submitting || !canSubmit || blocked}>
          {s.submitting ? m.submitting : m.submit}
        </button>
        {s.failure !== null && (
          <Notice tone="red">
            {m[s.failure.kind]}
            {s.failure.code !== null && ` (${s.failure.code})`}
          </Notice>
        )}
        {s.failure?.kind === "conflict" && (
          <button type="button" className="button small" onClick={() => void controller.reload()}>{m.reload}</button>
        )}
      </form>
      {s.comments.length === 0 ? (
        <p className="muted">{m.posted}: {m.empty}</p>
      ) : (
        <div className="thread" role="list" aria-label={m.posted}>
          {s.comments.map((c) => (
            <div className="thread-item" role="listitem" key={c.id}>
              <span className="thread-dot" />
              <div>
                <div className="thread-meta">
                  <strong>{person === undefined ? c.authorId : <PersonName {...person(c.authorId)} />}</strong>
                  <time dateTime={c.createdAt}>{timezone === undefined ? c.createdAt : formatCreatedAt(c.createdAt, timezone)}</time>
                </div>
                <p>{c.text}</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

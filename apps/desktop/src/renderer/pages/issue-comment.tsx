import { useSyncExternalStore } from "react";
import type { IssueCommentController } from "./issue-comment-controller.js";
import { issueCommentMessages as m } from "./issue-comment-messages.js";

export function IssueCommentForm({
  controller,
  canSubmit,
  blocked = false,
}: {
  controller: IssueCommentController;
  /** False while the detail is loading or its last read carried no ETag. */
  canSubmit: boolean;
  /** Offline decision for ISSUE_MUTATION is "not allowed". */
  blocked?: boolean;
}) {
  const s = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  return (
    <section aria-label={m.title}>
      <h4>{m.title}</h4>
      <form
        aria-label={m.text}
        onSubmit={(e) => {
          e.preventDefault();
          void controller.submit();
        }}
      >
        <label>
          {m.text}
          <textarea value={s.text} disabled={s.submitting} onChange={(e) => controller.edit(e.target.value)} />
        </label>
        {s.textInvalid && <p role="alert">{m.text}: {m.textInvalid}</p>}
        {blocked && <p role="status">{m.offline}</p>}
        <button type="submit" disabled={s.submitting || !canSubmit || blocked}>
          {s.submitting ? m.submitting : m.submit}
        </button>
        {s.failure !== null && (
          <p role="alert">
            {m[s.failure.kind]}
            {s.failure.code !== null && ` (${s.failure.code})`}
          </p>
        )}
        {s.failure?.kind === "conflict" && (
          <button type="button" onClick={() => void controller.reload()}>{m.reload}</button>
        )}
      </form>
      {s.comments.length > 0 && (
        <ul aria-label={m.posted}>
          {s.comments.map((c) => (
            <li key={c.id}>{c.text}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

import { useSyncExternalStore } from "react";
import type { IssueCommentController } from "./issue-comment-controller.js";
import { issueCommentMessages as m } from "./issue-comment-messages.js";

export function IssueCommentForm({
  controller,
  canSubmit,
}: {
  controller: IssueCommentController;
  /** False while the detail is loading or its last read carried no ETag. */
  canSubmit: boolean;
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
        <button type="submit" disabled={s.submitting || !canSubmit}>
          {s.submitting ? m.submitting : m.submit}
        </button>
        {s.failure !== null && (
          <p role="alert">
            {s.failure.kind === "conflict" ? m.conflict : s.failure.kind === "failed" ? m.failed : m.requestFailed}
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

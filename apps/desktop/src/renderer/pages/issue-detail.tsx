import { useEffect, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { formatCreatedAt, statusIcon, statusLabel } from "./issue-list.js";
import { IssueDetailController, type IssueDetailApi } from "./issue-detail-controller.js";
import { IssueTransitionController, type IssueTransitionApi } from "./issue-transition-controller.js";
import { IssueTransitionForm } from "./issue-transition.js";
import { IssueCommentController, type IssueCommentApi } from "./issue-comment-controller.js";
import { IssueCommentForm } from "./issue-comment.js";
import { issueDetailMessages as m } from "./issue-detail-messages.js";

export function IssueDetailPanel({
  api,
  projectId,
  issueId,
  timezone,
  onClose,
}: {
  api: IssueDetailApi & IssueTransitionApi & IssueCommentApi;
  projectId: string;
  issueId: string;
  timezone: string;
  onClose: () => void;
}) {
  const [controllers, setControllers] = useState<{
    detail: IssueDetailController;
    transition: IssueTransitionController;
    comment: IssueCommentController;
  } | null>(null);
  useEffect(() => {
    const detail = new IssueDetailController(api, projectId, issueId);
    const transition = new IssueTransitionController(api, detail, projectId, issueId);
    const comment = new IssueCommentController(api, detail, projectId, issueId);
    setControllers({ detail, transition, comment });
    void detail.load();
    return () => {
      comment.dispose();
      transition.dispose();
      detail.dispose();
    };
  }, [api, projectId, issueId]);
  if (controllers === null) return <p>{desktopMessages.loading}</p>;
  return (
    <DetailContent
      controller={controllers.detail}
      transition={controllers.transition}
      comment={controllers.comment}
      timezone={timezone}
      onClose={onClose}
    />
  );
}

function DetailContent({
  controller,
  transition,
  comment,
  timezone,
  onClose,
}: {
  controller: IssueDetailController;
  transition: IssueTransitionController;
  comment: IssueCommentController;
  timezone: string;
  onClose: () => void;
}) {
  const { status, issue, error } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  return (
    <aside aria-label={m.title}>
      <h3>{m.title}</h3>
      <button type="button" onClick={onClose}>{m.close}</button>
      {status === "loading" && <p>{desktopMessages.loading}</p>}
      {status === "error" && (
        <>
          <p role="alert">{m.loadFailed} ({error})</p>
          <button type="button" onClick={() => void controller.reload()}>{m.reload}</button>
        </>
      )}
      {status === "ready" && issue !== null && (
        <>
          <dl>
            <dt>{m.colTitle}</dt>
            <dd>{issue.title}</dd>
            <dt>{m.colStatus}</dt>
            <dd>
              <span aria-hidden="true">{statusIcon(issue.status)} </span>
              {statusLabel(issue.status)}
            </dd>
            <dt>{m.colAssignee}</dt>
            <dd>{issue.assigneeId}</dd>
            <dt>{m.colSource}</dt>
            <dd>{issue.source.kind}</dd>
            <dt>{m.colCreatedAt}</dt>
            <dd>{formatCreatedAt(issue.createdAt, timezone)}</dd>
            <dt>{m.colRevision}</dt>
            <dd>{String(issue.revision)}</dd>
          </dl>
          {controller.ifMatch() === undefined && <p>{m.editingUnavailable}</p>}
        </>
      )}
      {issue !== null && status !== "error" && (
        <IssueTransitionForm controller={transition} canSubmit={status === "ready" && controller.ifMatch() !== undefined} />
      )}
      {issue !== null && status !== "error" && (
        <IssueCommentForm controller={comment} canSubmit={status === "ready" && controller.ifMatch() !== undefined} />
      )}
    </aside>
  );
}

import { useEffect, useState, useSyncExternalStore } from "react";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import { desktopMessages } from "../messages.js";
import { formatCreatedAt, statusIcon, statusLabel } from "./issue-list.js";
import { IssueDetailController, type IssueDetailApi } from "./issue-detail-controller.js";
import { IssueTransitionController, type IssueTransitionApi } from "./issue-transition-controller.js";
import { IssueTransitionForm } from "./issue-transition.js";
import { IssueCommentController, type IssueCommentApi } from "./issue-comment-controller.js";
import { IssueCommentForm } from "./issue-comment.js";
import { IssueImageController, type IssueImageApi, type IssueImageState } from "./issue-image-controller.js";
import { issueDetailMessages as m } from "./issue-detail-messages.js";

export function IssueDetailPanel({
  api,
  projectId,
  issueId,
  timezone,
  onClose,
  offlineDecision,
}: {
  api: IssueDetailApi & IssueTransitionApi & IssueCommentApi & IssueImageApi;
  projectId: string;
  issueId: string;
  timezone: string;
  onClose: () => void;
  offlineDecision?: OfflineDecision;
}) {
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const [controllers, setControllers] = useState<{
    detail: IssueDetailController;
    transition: IssueTransitionController;
    comment: IssueCommentController;
  } | null>(null);
  useEffect(() => {
    const detail = new IssueDetailController(api, projectId, issueId);
    const transition = new IssueTransitionController(api, detail, projectId, issueId, undefined, canSubmit);
    const comment = new IssueCommentController(api, detail, projectId, issueId, undefined, canSubmit);
    setControllers({ detail, transition, comment });
    void detail.load();
    return () => {
      comment.dispose();
      transition.dispose();
      detail.dispose();
    };
  }, [api, projectId, issueId, canSubmit]);
  if (controllers === null) return <p>{desktopMessages.loading}</p>;
  return (
    <DetailContent
      api={api}
      controller={controllers.detail}
      transition={controllers.transition}
      comment={controllers.comment}
      timezone={timezone}
      blocked={blocked}
      onClose={onClose}
    />
  );
}

function DetailContent({
  api,
  controller,
  transition,
  comment,
  timezone,
  blocked,
  onClose,
}: {
  api: IssueImageApi;
  controller: IssueDetailController;
  transition: IssueTransitionController;
  comment: IssueCommentController;
  timezone: string;
  blocked: boolean;
  onClose: () => void;
}) {
  const { status, issue, error } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const viewpointId = status === "ready" ? issue?.viewpointId : undefined;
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
          {viewpointId !== undefined && (
            <IssueImage key={`${issue.projectId}/${viewpointId}`} api={api} projectId={issue.projectId} viewpointId={viewpointId} />
          )}
          {controller.ifMatch() === undefined && <p>{m.editingUnavailable}</p>}
        </>
      )}
      {issue !== null && status !== "error" && (
        <IssueTransitionForm controller={transition} canSubmit={status === "ready" && controller.ifMatch() !== undefined} blocked={blocked} />
      )}
      {issue !== null && status !== "error" && (
        <IssueCommentForm controller={comment} canSubmit={status === "ready" && controller.ifMatch() !== undefined} blocked={blocked} />
      )}
    </aside>
  );
}

function IssueImage({ api, projectId, viewpointId }: { api: IssueImageApi; projectId: string; viewpointId: string }) {
  const [controller] = useState(() => new IssueImageController(api));
  useEffect(() => {
    void controller.load(projectId, viewpointId);
    return () => controller.dispose();
  }, [controller, projectId, viewpointId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  return (
    <section>
      {state.kind === "ready" && <img src={state.url} alt={m.imageAlt} />}
      {state.kind === "notReady" && (
        <button type="button" onClick={() => void controller.reload()}>{m.imageReload}</button>
      )}
      <p role="status">{statusText(state)}</p>
    </section>
  );
}

function statusText(state: IssueImageState): string {
  if (state.kind === "notReady") return m.imageNotReady;
  if (state.kind === "error") return m.imageError;
  return "";
}

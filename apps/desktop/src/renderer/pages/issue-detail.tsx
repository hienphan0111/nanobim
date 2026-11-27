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
import { FocusController, serverFocusSend, type FocusState, type ServerFocusApi } from "./focus-controller.js";
import { focusMessages } from "./focus-messages.js";
import type { RevitContext } from "./revit-connection-controller.js";

export function IssueDetailPanel({
  api,
  projectId,
  issueId,
  timezone,
  onClose,
  offlineDecision,
  focusApi,
  contexts = [],
}: {
  api: IssueDetailApi & IssueTransitionApi & IssueCommentApi & IssueImageApi;
  projectId: string;
  issueId: string;
  timezone: string;
  onClose: () => void;
  offlineDecision?: OfflineDecision;
  /** Present only when `desktop.focusServerViewpoint` is advertised and the local methods are enabled. */
  focusApi?: ServerFocusApi;
  /** Latest Revit contexts from the connection section, in the order the agent returned them. */
  contexts?: readonly RevitContext[];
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
      focusApi={focusApi}
      contexts={contexts}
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
  focusApi,
  contexts,
}: {
  api: IssueImageApi;
  controller: IssueDetailController;
  transition: IssueTransitionController;
  comment: IssueCommentController;
  timezone: string;
  blocked: boolean;
  onClose: () => void;
  focusApi?: ServerFocusApi;
  contexts: readonly RevitContext[];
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
          {viewpointId !== undefined && focusApi !== undefined && issue.source.kind === "MODEL" && (
            <IssueFocus
              key={`${issue.projectId}/${issue.id}`}
              focusApi={focusApi}
              projectId={issue.projectId}
              viewpointId={viewpointId}
              bindingId={issue.source.bindingId}
              // The maintainer's decision: the first context of the binding, in agent order.
              context={issue.source.bindingId === undefined ? undefined : contexts.find((c) => c.bindingId === issue.source.bindingId)}
            />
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

function focusLines(focus: FocusState): string[] {
  if (focus.kind === "success") return focus.lines;
  if (focus.kind === "error") return [focus.message];
  return [];
}

function IssueFocus({ focusApi, projectId, viewpointId, bindingId, context }: {
  focusApi: ServerFocusApi;
  projectId: string;
  viewpointId: string;
  bindingId: string | undefined;
  context: RevitContext | undefined;
}) {
  const [controller] = useState(
    () => new FocusController({ send: serverFocusSend(focusApi), newIntentId: () => crypto.randomUUID(), variant: "issue" }),
  );
  // Another session, epoch or document, or the context disappearing, invalidates any result or in-flight reply.
  const contextKey = context === undefined ? "" : `${context.sessionId}\n${context.epoch}\n${context.documentKey}`;
  useEffect(() => {
    controller.reset();
    return () => controller.reset();
  }, [controller, projectId, viewpointId, bindingId, contextKey]);
  const focus = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const busy = focus.kind === "busy";
  return (
    <div>
      <button
        type="button"
        aria-label={m.focusLabel}
        disabled={busy}
        onClick={() => {
          if (busy) return;
          if (context === undefined) controller.failWithoutSend("CONTEXT_MISMATCH");
          else void controller.focus({ projectId, viewpointId, context });
        }}
      >
        {busy ? focusMessages.busy : m.focusButton}
      </button>
      <div role="status">
        {focusLines(focus).map((line) => <p key={line}>{line}</p>)}
      </div>
    </div>
  );
}

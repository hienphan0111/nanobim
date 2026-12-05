import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import { desktopMessages } from "../messages.js";
import { formatCreatedAt, sourceLabel, statusIcon, statusLabel, statusTone } from "./issue-list.js";
import { Badge, EmptyState, Notice, Panel, PersonName } from "../ui/components.js";
import { Icon } from "../ui/icons.js";
import "./issue-detail.css";
import { IssueDetailController, type IssueDetailApi } from "./issue-detail-controller.js";
import { IssueTransitionController, type IssueTransitionApi } from "./issue-transition-controller.js";
import { IssueTransitionForm } from "./issue-transition.js";
import type { IssueEvidenceApi } from "./issue-evidence-attach.js";
import { IssueEditController, type IssueEditApi } from "./issue-edit-controller.js";
import { IssueEditForm } from "./issue-edit.js";
import { severityLabel, formatDueDate, SEVERITY_TONES } from "./issue-list.js";
import { isOverdue } from "@mach-bim/issue-core";
import { IssueCommentController, type IssueCommentApi } from "./issue-comment-controller.js";
import { IssueCommentForm } from "./issue-comment.js";
import { IssueTimelineController, type IssueEvidenceApi as IssueEvidenceImageApi, type IssueActivityEntry, type IssueTimelineApi } from "./issue-timeline-controller.js";
import { IssueTimelineSection } from "./issue-timeline.js";
import { IssueImageController, type IssueImageApi, type IssueImageState } from "./issue-image-controller.js";
import { issueDetailMessages as m } from "./issue-detail-messages.js";
import { FocusController, serverFocusSend, type FocusState, type ServerFocusApi } from "./focus-controller.js";
import { focusMessages } from "./focus-messages.js";
import { IssueFindingStatusController, type IssueFindingStatus, type IssueFindingStatusApi } from "./issue-finding-status-controller.js";
import { issueFindingStatusMessages as fm } from "./issue-finding-status-messages.js";
import { EMPTY_DIRECTORY, type MemberDirectory } from "./member-directory.js";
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
  onIssueChanged,
  directory = EMPTY_DIRECTORY,
  evidenceApi,
}: {
  api: IssueDetailApi & IssueTransitionApi & IssueCommentApi & IssueImageApi & IssueEditApi & IssueTimelineApi & IssueEvidenceImageApi & IssueFindingStatusApi;
  projectId: string;
  issueId: string;
  timezone: string;
  onClose: () => void;
  offlineDecision?: OfflineDecision;
  /** Present only when `desktop.focusServerViewpoint` is advertised and the local methods are enabled. */
  focusApi?: ServerFocusApi;
  /** Latest Revit contexts from the connection section, in the order the agent returned them. */
  contexts?: readonly RevitContext[];
  /** Called after a transition succeeded, so the list can refresh its counts. */
  onIssueChanged?: () => void;
  directory?: MemberDirectory;
  /** Enables image attachments on SUBMIT / VERIFY_CLOSE. */
  evidenceApi?: IssueEvidenceApi;
}) {
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const [controllers, setControllers] = useState<{
    detail: IssueDetailController;
    transition: IssueTransitionController;
    comment: IssueCommentController;
    edit: IssueEditController;
    timeline: IssueTimelineController;
  } | null>(null);
  useEffect(() => {
    const detail = new IssueDetailController(api, projectId, issueId);
    const timeline = new IssueTimelineController(api, projectId, issueId);
    // A transition or an edit adds an activity entry: reload the timeline as well as the list counts.
    const changed = (): void => {
      onIssueChanged?.();
      void timeline.refresh();
    };
    const transition = new IssueTransitionController(api, detail, projectId, issueId, undefined, canSubmit, changed, {
      ...(evidenceApi === undefined ? {} : { evidenceApi }),
      currentAssigneeId: () => detail.getState().issue?.assigneeId ?? null,
    });
    const comment = new IssueCommentController(api, detail, projectId, issueId, undefined, canSubmit, (c) => {
      const entry: IssueActivityEntry = {
        id: c.id, issueId: c.issueId, at: c.createdAt, actorId: c.authorId, kind: "COMMENTED", note: c.text,
        fromStatus: null, toStatus: null, previousAssigneeId: null, newAssigneeId: null,
        changedFields: [], evidenceRevisionIds: c.attachmentRevisionIds, repairRevisionId: null,
      };
      timeline.append(entry);
      void timeline.refresh();
    });
    const edit = new IssueEditController(api, detail, () => detail.getState().issue, projectId, issueId, undefined, canSubmit, changed);
    setControllers({ detail, transition, comment, edit, timeline });
    void detail.load();
    void timeline.load();
    return () => {
      timeline.dispose();
      edit.dispose();
      comment.dispose();
      transition.dispose();
      detail.dispose();
    };
  }, [api, projectId, issueId, canSubmit, onIssueChanged, evidenceApi]);
  if (controllers === null) return <p className="muted">{desktopMessages.loading}</p>;
  return (
    <DetailContent
      api={api}
      controller={controllers.detail}
      transition={controllers.transition}
      comment={controllers.comment}
      edit={controllers.edit}
      timeline={controllers.timeline}
      issueId={issueId}
      timezone={timezone}
      blocked={blocked}
      onClose={onClose}
      focusApi={focusApi}
      contexts={contexts}
      directory={directory}
      hasEvidence={evidenceApi !== undefined}
    />
  );
}

function DetailContent({
  api,
  controller,
  transition,
  comment,
  edit,
  timeline,
  issueId,
  timezone,
  blocked,
  onClose,
  focusApi,
  contexts,
  directory,
  hasEvidence,
}: {
  api: IssueImageApi & IssueFindingStatusApi & IssueEvidenceImageApi;
  controller: IssueDetailController;
  transition: IssueTransitionController;
  comment: IssueCommentController;
  edit: IssueEditController;
  timeline: IssueTimelineController;
  issueId: string;
  timezone: string;
  blocked: boolean;
  onClose: () => void;
  focusApi?: ServerFocusApi;
  contexts: readonly RevitContext[];
  directory: MemberDirectory;
  hasEvidence: boolean;
}) {
  useSyncExternalStore(directory.subscribe, directory.getState, directory.getState);
  const canManage = directory.currentUserCan("issue.manage");
  const canWrite = directory.currentUserCan("member.write");
  const { status, issue, error } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const viewpointId = status === "ready" ? issue?.viewpointId : undefined;
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Opening a detail, or switching it to another issue, moves focus to its heading.
  useEffect(() => {
    headingRef.current?.focus();
  }, [issueId]);
  return (
    <Panel
      label={m.title}
      title={m.title}
      titleRef={headingRef}
      // The evidence dialog stops Escape itself, so only an unhandled Escape closes the detail.
      // An Escape that cancels an IME composition (Vietnamese input) must not close it.
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.stopPropagation();
          onClose();
        }
      }}
      actions={
        <button type="button" className="icon-button" aria-label={m.close} onClick={onClose}>
          <Icon name="close" />
        </button>
      }
    >
      <div className="issue-inspector">
        {status === "loading" && <p className="muted">{desktopMessages.loading}</p>}
        {status === "error" && (
          <Notice tone="red">
            {m.loadFailed} ({error}){" "}
            <button type="button" className="button small" onClick={() => void controller.reload()}>{m.reload}</button>
          </Notice>
        )}
        {status === "ready" && issue !== null && (
          <>
            <dl className="issue-meta">
              <div className="issue-meta-wide">
                <dt>{m.colTitle}</dt>
                <dd><strong>{issue.code}</strong> <strong>{issue.title}</strong></dd>
              </div>
              <div>
                <dt>{m.colStatus}</dt>
                <dd>
                  <Badge tone={statusTone(issue.status)}>
                    <span aria-hidden="true">{statusIcon(issue.status)} </span>
                    {statusLabel(issue.status)}
                  </Badge>
                </dd>
              </div>
              <div>
                <dt>{m.colSeverity}</dt>
                <dd>
                  {issue.severity === undefined ? m.noValue : (
                    <Badge tone={SEVERITY_TONES[issue.severity] ?? "gray"}>{severityLabel(issue.severity)}</Badge>
                  )}
                </dd>
              </div>
              <div>
                <dt>{m.colDueDate}</dt>
                <dd className={isOverdue({ status: issue.status, dueDate: issue.dueDate }, new Date(), timezone) ? "issue-due overdue" : "issue-due"}>
                  {issue.dueDate ? formatDueDate(issue.dueDate) : m.noValue}
                </dd>
              </div>
              <div>
                <dt>{m.colAssignee}</dt>
                <dd><PersonName {...directory.label(issue.assigneeId)} /></dd>
              </div>
              <div>
                <dt>{m.colSource}</dt>
                <dd>{sourceLabel(issue.source.kind)}</dd>
              </div>
              {issue.createdBy != null && (
                <div>
                  <dt>{m.colCreator}</dt>
                  <dd><PersonName {...directory.label(issue.createdBy)} /></dd>
                </div>
              )}
              <div>
                <dt>{m.colCreatedAt}</dt>
                <dd>{formatCreatedAt(issue.createdAt, timezone)}</dd>
              </div>
              <div>
                <dt>{m.colRevision}</dt>
                <dd>{String(issue.revision)}</dd>
              </div>
              <div className="issue-meta-wide">
                <dt>{m.colDescription}</dt>
                <dd className="issue-description">{issue.description ? issue.description : m.noValue}</dd>
              </div>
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
            {issue.findingId != null && (
              <IssueFindingStatus key={`${issue.projectId}/${issue.id}/${issue.findingId}`} api={api} projectId={issue.projectId} issueId={issue.id} findingId={issue.findingId} timezone={timezone} />
            )}
            {controller.ifMatch() === undefined && <p className="muted">{m.editingUnavailable}</p>}
          </>
        )}
        {issue !== null && status !== "error" && canManage && (
          <IssueEditForm
            controller={edit}
            canEdit={status === "ready" && issue.status !== "CLOSED" && controller.ifMatch() !== undefined}
            blocked={blocked}
          />
        )}
        {issue !== null && status !== "error" && (
          <IssueTransitionForm controller={transition} issue={issue} directory={directory} hasEvidence={hasEvidence} canSubmit={status === "ready" && controller.ifMatch() !== undefined} blocked={blocked} />
        )}
        {issue !== null && status !== "error" && (
          <IssueTimelineSection
            key={`${issue.projectId}/${issue.id}`}
            api={api}
            controller={timeline}
            projectId={issue.projectId}
            issueId={issue.id}
            timezone={timezone}
            person={(id) => directory.label(id)}
            creationImages={issue.attachmentRevisionIds}
          />
        )}
        {issue !== null && status !== "error" && canWrite && (
          <IssueCommentForm controller={comment} canSubmit={status === "ready" && controller.ifMatch() !== undefined} blocked={blocked} />
        )}
      </div>
    </Panel>
  );
}

function IssueFindingStatus({ api, projectId, issueId, findingId, timezone }: {
  api: IssueFindingStatusApi;
  projectId: string;
  issueId: string;
  findingId: string;
  timezone: string;
}) {
  const [controller, setController] = useState<IssueFindingStatusController | null>(null);
  useEffect(() => {
    const c = new IssueFindingStatusController(api, projectId, issueId, findingId);
    setController(c);
    void c.load();
    return () => c.dispose();
  }, [api, projectId, issueId, findingId]);
  if (controller === null) return null;
  return <IssueFindingStatusView controller={controller} timezone={timezone} />;
}

function IssueFindingStatusView({ controller, timezone }: { controller: IssueFindingStatusController; timezone: string }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  // A 404 means the issue has no finding server-side: no panel rather than an error.
  if (state.kind === "idle" || (state.kind === "failed" && state.errorKind === "NOT_FOUND")) return null;
  const latest = state.kind === "loaded" ? state.status.latest : null;
  const show = (v: string | number | boolean | null | undefined) => (v === null || v === undefined ? fm.noValue : String(v));
  return (
    <Panel
      label={fm.title}
      title={fm.title}
      actions={<button type="button" className="button small" onClick={() => void controller.reload()}>{fm.reload}</button>}
    >
      <div className="issue-finding-status">
        {state.kind === "loading" && <p className="muted">{fm.loading}</p>}
        {state.kind === "failed" && <Notice tone="red">{fm.loadFailed} ({state.errorKind})</Notice>}
        {state.kind === "loaded" && latest === null && <EmptyState title={fm.noLatest} />}
        {latest !== null && (
          <>
            <FindingOutcome latest={latest} />
            <dl className="issue-meta">
              <div><dt>{fm.run}</dt><dd>{latest.runId}</dd></div>
              <div><dt>{fm.completedAt}</dt><dd>{formatCreatedAt(latest.completedAt, timezone)}</dd></div>
              {latest.result === "STILL_FAILING" && (
                <>
                  <div><dt>{fm.actual}</dt><dd>{show(latest.actual)}</dd></div>
                  <div><dt>{fm.expected}</dt><dd>{show(latest.expected)}</dd></div>
                </>
              )}
            </dl>
          </>
        )}
      </div>
    </Panel>
  );
}

type LatestRescan = NonNullable<IssueFindingStatus["latest"]>;

/** A finding missing from a PARTIAL run is never shown as gone: only a full run may report NOT_FOUND. */
function FindingOutcome({ latest }: { latest: LatestRescan }) {
  if (latest.result === "STILL_FAILING") return <Badge tone="red">{fm.stillFailing}</Badge>;
  if (latest.result === "NOT_FOUND" && latest.state !== "PARTIAL") {
    return (
      <>
        <Badge tone="amber">{fm.notFound}</Badge>
        <Notice tone="amber">{fm.notFoundNote}</Notice>
      </>
    );
  }
  return (
    <>
      <Badge tone="gray">{fm.notEvaluated}</Badge>
      <Notice tone="amber">{fm.notEvaluatedNote}</Notice>
    </>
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
    <section className="issue-image">
      {state.kind === "ready" && <img src={state.url} alt={m.imageAlt} />}
      {state.kind === "notReady" && (
        <button type="button" className="button small" onClick={() => void controller.reload()}>{m.imageReload}</button>
      )}
      <p role="status" className="muted">{statusText(state)}</p>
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
    <div className="issue-actions">
      <button
        type="button"
        className="button small"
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

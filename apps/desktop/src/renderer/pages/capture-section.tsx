import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { Notice, Panel } from "../ui/components.js";
import "./model-check-sections.css";
import { formatInZone } from "../format-time.js";
import { captureErrorMessage, captureMessages as m } from "./capture-messages.js";
import type { CaptureController, CaptureState } from "./capture-controller.js";
import { focusMessages as fm } from "./focus-messages.js";
import type { FocusController, FocusState } from "./focus-controller.js";
import type { RevitContext } from "./revit-connection-controller.js";
import { IssueCreateForm } from "./issue-create.js";
import type { IssueCreateApi, IssueCreateValues } from "./issue-create-controller.js";
import type { IssueFromCaptureController, IssueFromCaptureState } from "./issue-from-capture-controller.js";
import {
  issueFromCaptureErrorMessage,
  issueFromCaptureMessages as im,
  type IssueFromCaptureStep,
} from "./issue-from-capture-messages.js";
import { pendingIssueOpen } from "./pending-issue-open.js";
import { EMPTY_DIRECTORY, type MemberDirectory } from "./member-directory.js";

export interface CaptureSectionProps {
  controller: CaptureController;
  focusController: FocusController;
  projectId: string;
  timezone: string;
  context: RevitContext;
  activeView: { uniqueId: string; name: string } | undefined;
  issueController: IssueFromCaptureController;
  /** Only used to mount the shared issue form; the submit goes through `issueController`. */
  issueApi: IssueCreateApi;
  userId: string | null;
  /** Model name for "Nguồn: model …"; falls back to the document key of the context. */
  modelName?: string | undefined;
  /** Project members: assignee names in the issue form, and whether this user may create an issue. */
  directory?: MemberDirectory;
}

const FIXED_SOURCE = { kind: "MODEL" } as const;

// Upload and finalize are both "uploading the image"; step 3 saves the viewpoint, step 4 creates the issue.
const ISSUE_STEP_TEXT: Record<IssueFromCaptureStep, string> = {
  1: im.uploading,
  2: im.uploading,
  3: im.savingViewpoint,
  4: im.creatingIssue,
};

function issueLiveText(s: IssueFromCaptureState): string {
  if (s.kind === "running") return ISSUE_STEP_TEXT[s.step];
  if (s.kind === "failed") return issueFromCaptureErrorMessage(s.step, s.errorKind);
  if (s.kind === "done") return im.created(s.issue.title);
  return "";
}

function IssueFromCapture({
  state, issueController, issueApi, projectId, userId, context, modelName, directory, onClose,
}: {
  directory: MemberDirectory;
  state: Extract<CaptureState, { kind: "done" }>;
  issueController: IssueFromCaptureController;
  issueApi: IssueCreateApi;
  projectId: string;
  userId: string | null;
  context: RevitContext;
  modelName: string | undefined;
  onClose: () => void;
}) {
  const run = useSyncExternalStore(issueController.subscribe, issueController.getState, issueController.getState);
  const running = run.kind === "running";
  const submitted = run.kind === "done";
  return (
    <div className="model-check-capture-issue">
      <img className="model-check-capture-thumb" src={state.image.imageUrl} alt={m.issueImageAlt} />
      <p>{m.issueSource(modelName ?? context.documentKey, state.viewName)}</p>
      {!submitted && (
        <IssueCreateForm
          api={issueApi}
          projectId={projectId}
          userId={userId}
          onCreated={() => undefined}
          onCancel={onClose}
          fixedSource={FIXED_SOURCE}
          directory={directory}
          busy={running}
          onSubmit={(values: IssueCreateValues) =>
            issueController.submit({ projectId, capture: state.viewpoint, values })
          }
        />
      )}
      {run.kind === "failed" && run.canRetry && (
        <button type="button" className="button small" onClick={() => void issueController.retry()}>{m.issueRetry}</button>
      )}
      {run.kind === "done" && (
        <a
          className="link-button"
          href="#/issues"
          onClick={(e) => {
            e.preventDefault();
            pendingIssueOpen.request(run.issue.id);
            window.location.hash = "#/issues";
          }}
        >
          {m.issueOpen}
        </a>
      )}
      <button type="button" className="button small ghost" disabled={running} onClick={onClose}>{m.issueCancel}</button>
    </div>
  );
}

function liveText(state: CaptureState): string {
  if (state.kind === "done") return m.captured(state.viewName);
  if (state.kind === "error") return captureErrorMessage(state.errorKind);
  return "";
}

/** One message for the live region: issue progress first, then focus result, then the capture outcome. */
function liveContent(state: CaptureState, issueOpen: boolean, issueRun: IssueFromCaptureState, focus: FocusState): ReactNode {
  if (state.kind === "done" && issueOpen && issueRun.kind !== "idle") return issueLiveText(issueRun);
  const lines = focusLines(focus);
  if (state.kind === "done" && lines.length > 0) return lines.map((line, i) => <p key={i}>{line}</p>);
  if (state.kind === "error") return <Notice tone="red">{liveText(state)}</Notice>;
  return liveText(state);
}

function focusLines(focus: FocusState): string[] {
  if (focus.kind === "success") return focus.lines;
  if (focus.kind === "error") return [focus.message];
  return [];
}

function CaptureImage({
  state, timezone, focusController, projectId, context,
}: {
  state: Extract<CaptureState, { kind: "done" }>;
  timezone: string;
  focusController: FocusController;
  projectId: string;
  context: RevitContext;
}) {
  const focus = useSyncExternalStore(focusController.subscribe, focusController.getState, focusController.getState);
  const focusBusy = focus.kind === "busy";
  const [expired, setExpired] = useState(false);
  const { viewpoint, image, viewName } = state;
  return (
    <div>
      {expired ? (
        <Notice tone="amber">{captureErrorMessage("NOT_FOUND")}</Notice>
      ) : (
        <img
          src={image.imageUrl}
          alt={m.alt(viewName)}
          className="model-check-capture-image"
          onError={() => setExpired(true)}
        />
      )}
      <dl className="model-check-facts">
        <dt>{m.capturedAtLabel}</dt>
        <dd><time dateTime={viewpoint.capturedAt}>{formatInZone(viewpoint.capturedAt, timezone)}</time></dd>
        <dt>{m.viewLabel}</dt>
        <dd>{viewName}</dd>
        <dt>{m.elementCountLabel}</dt>
        <dd>{viewpoint.target?.elementUniqueIds.length ?? 0}</dd>
        <dt>{m.sha256Label}</dt>
        <dd title={viewpoint.imageSha256}>{viewpoint.imageSha256.slice(0, 12)}</dd>
      </dl>
      <p className="model-check-lead">{m.notUploaded}</p>
      <button
        type="button"
        className="button small"
        disabled={focusBusy}
        onClick={() => {
          if (focusBusy) return;
          void focusController.focus({ projectId, viewpointId: viewpoint.id, viewName, context });
        }}
      >
        {focusBusy ? fm.busy : fm.button}
      </button>
    </div>
  );
}

export function CaptureSection({
  controller, focusController, projectId, timezone, context, activeView, issueController, issueApi, userId, modelName,
  directory = EMPTY_DIRECTORY,
}: CaptureSectionProps) {
  useSyncExternalStore(directory.subscribe, directory.getState, directory.getState);
  const canCreateIssue = directory.currentUserCan("issue.manage");
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [includeSelection, setIncludeSelection] = useState(true);
  const focus = useSyncExternalStore(focusController.subscribe, focusController.getState, focusController.getState);
  const issueRun = useSyncExternalStore(issueController.subscribe, issueController.getState, issueController.getState);
  const [issueOpen, setIssueOpen] = useState(false);
  useEffect(() => {
    focusController.reset();
    issueController.reset();
    setIssueOpen(false);
  }, [focusController, issueController, state]);
  // A project change drops the run too, even if the capture state object did not change.
  useEffect(() => {
    issueController.reset();
    setIssueOpen(false);
  }, [issueController, projectId]);
  const titleId = useId();
  const busy = state.kind === "capturing";
  return (
    <Panel title={m.sectionTitle} titleId={titleId}>
      <p className="model-check-lead">{activeView === undefined ? m.noActiveView : m.activeView(activeView.name)}</p>
      <label className="check-label">
        <input
          type="checkbox"
          checked={includeSelection}
          onChange={(e) => setIncludeSelection(e.target.checked)}
        />
        {m.includeSelection}
      </label>
      <div className="model-check-actions">
        <button
          type="button"
          className="button primary"
          disabled={activeView === undefined || busy}
          onClick={() => {
            if (activeView === undefined || busy) return;
            void controller.capture({ projectId, context, activeView, includeSelection });
          }}
        >
          {busy ? m.busy : m.button}
        </button>
      </div>
      {state.kind === "done" && (
        <CaptureImage
          key={state.image.imageUrl}
          state={state}
          timezone={timezone}
          focusController={focusController}
          projectId={projectId}
          context={context}
        />
      )}
      {state.kind === "done" && !issueOpen && canCreateIssue && (
        <button type="button" className="button" onClick={() => setIssueOpen(true)}>{m.issueButton}</button>
      )}
      {state.kind === "done" && issueOpen && (
        <IssueFromCapture
          state={state}
          issueController={issueController}
          issueApi={issueApi}
          projectId={projectId}
          userId={userId}
          context={context}
          modelName={modelName}
          directory={directory}
          onClose={() => {
            issueController.reset();
            setIssueOpen(false);
          }}
        />
      )}
      <div className="model-check-capture-live" role="status" aria-live="polite" aria-atomic="true">
        {liveContent(state, issueOpen, issueRun, focus)}
      </div>
    </Panel>
  );
}

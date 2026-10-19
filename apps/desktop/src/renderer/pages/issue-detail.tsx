import { useEffect, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { formatCreatedAt, statusIcon, statusLabel } from "./issue-list.js";
import { IssueDetailController, type IssueDetailApi } from "./issue-detail-controller.js";
import { issueDetailMessages as m } from "./issue-detail-messages.js";

export function IssueDetailPanel({
  api,
  projectId,
  issueId,
  timezone,
  onClose,
}: {
  api: IssueDetailApi;
  projectId: string;
  issueId: string;
  timezone: string;
  onClose: () => void;
}) {
  const [controller, setController] = useState<IssueDetailController | null>(null);
  useEffect(() => {
    const c = new IssueDetailController(api, projectId, issueId);
    setController(c);
    void c.load();
    return () => c.dispose();
  }, [api, projectId, issueId]);
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <DetailContent controller={controller} timezone={timezone} onClose={onClose} />;
}

function DetailContent({
  controller,
  timezone,
  onClose,
}: {
  controller: IssueDetailController;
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
    </aside>
  );
}

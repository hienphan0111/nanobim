import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { formatInZone } from "../format-time.js";
import { captureErrorMessage, captureMessages as m } from "./capture-messages.js";
import type { CaptureController, CaptureState } from "./capture-controller.js";
import { focusMessages as fm } from "./focus-messages.js";
import type { FocusController, FocusState } from "./focus-controller.js";
import type { RevitContext } from "./revit-connection-controller.js";

export interface CaptureSectionProps {
  controller: CaptureController;
  focusController: FocusController;
  projectId: string;
  timezone: string;
  context: RevitContext;
  activeView: { uniqueId: string; name: string } | undefined;
}

function liveText(state: CaptureState): string {
  if (state.kind === "done") return m.captured(state.viewName);
  if (state.kind === "error") return captureErrorMessage(state.errorKind);
  return "";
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
        <p>{captureErrorMessage("NOT_FOUND")}</p>
      ) : (
        <img
          src={image.imageUrl}
          alt={m.alt(viewName)}
          style={{ maxWidth: "100%", height: "auto" }}
          onError={() => setExpired(true)}
        />
      )}
      <dl>
        <dt>{m.capturedAtLabel}</dt>
        <dd><time dateTime={viewpoint.capturedAt}>{formatInZone(viewpoint.capturedAt, timezone)}</time></dd>
        <dt>{m.viewLabel}</dt>
        <dd>{viewName}</dd>
        <dt>{m.elementCountLabel}</dt>
        <dd>{viewpoint.target?.elementUniqueIds.length ?? 0}</dd>
        <dt>{m.sha256Label}</dt>
        <dd title={viewpoint.imageSha256}>{viewpoint.imageSha256.slice(0, 12)}</dd>
      </dl>
      <p>{m.notUploaded}</p>
      <button
        type="button"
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

export function CaptureSection({ controller, focusController, projectId, timezone, context, activeView }: CaptureSectionProps) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [includeSelection, setIncludeSelection] = useState(true);
  const focus = useSyncExternalStore(focusController.subscribe, focusController.getState, focusController.getState);
  useEffect(() => {
    focusController.reset();
  }, [focusController, state]);
  const titleId = useId();
  const busy = state.kind === "capturing";
  return (
    <section aria-labelledby={titleId}>
      <h3 id={titleId}>{m.sectionTitle}</h3>
      <p>{activeView === undefined ? m.noActiveView : m.activeView(activeView.name)}</p>
      <label>
        <input
          type="checkbox"
          checked={includeSelection}
          onChange={(e) => setIncludeSelection(e.target.checked)}
        />
        {m.includeSelection}
      </label>
      <button
        type="button"
        disabled={activeView === undefined || busy}
        onClick={() => {
          if (activeView === undefined || busy) return;
          void controller.capture({ projectId, context, activeView, includeSelection });
        }}
      >
        {busy ? m.busy : m.button}
      </button>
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
      <div role="status" aria-live="polite" aria-atomic="true">
        {state.kind === "done" && focusLines(focus).length > 0
          ? focusLines(focus).map((line, i) => <p key={i}>{line}</p>)
          : liveText(state)}
      </div>
    </section>
  );
}

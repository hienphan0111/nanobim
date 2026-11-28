import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { PROJECT_MODES, ProjectCreateController, type ProjectCreateApi } from "./project-create-controller.js";
import { Notice, Panel } from "../ui/components.js";
import "./project-catalog.css";
import { projectCreateMessages as m } from "./project-create-messages.js";

export function ProjectCreateForm({
  api,
  userId,
  onCreated,
  onCancel,
}: {
  api: ProjectCreateApi;
  userId: string | null;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const [controller, setController] = useState<ProjectCreateController | null>(null);
  const created = useRef(onCreated);
  created.current = onCreated;
  useEffect(() => {
    const c = new ProjectCreateController(api, userId, () => created.current());
    setController(c);
    return () => c.dispose();
  }, [api, userId]);
  if (controller === null) return <p>{desktopMessages.loading}</p>;
  return <FormContent controller={controller} canSubmit={userId !== null} onCancel={onCancel} />;
}

function FormContent({
  controller,
  canSubmit,
  onCancel,
}: {
  controller: ProjectCreateController;
  canSubmit: boolean;
  onCancel: () => void;
}) {
  const { values, fieldErrors, submitting, error } = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );
  const err = (path: string) =>
    fieldErrors[path] === undefined ? null : <small role="alert" className="project-field-error">{m.fieldErrors[path] ?? m.invalidField}</small>;
  return (
    <Panel title={m.title}>
    <form
      aria-label={m.title}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <div className="form-grid">
      <div>
      <label className="field">
        {m.fieldCode}
        <input disabled={submitting} value={values.code} onChange={(e) => controller.setField("code", e.target.value)} />
      </label>
      {err("/code")}
      </div>
      <div>
      <label className="field">
        {m.fieldName}
        <input disabled={submitting} value={values.name} onChange={(e) => controller.setField("name", e.target.value)} />
      </label>
      {err("/name")}
      </div>
      <div>
      <label className="field">
        {m.fieldMode}
        <select
          disabled={submitting}
          value={values.mode}
          onChange={(e) => {
            const mode = PROJECT_MODES.find((x) => x === e.target.value);
            if (mode !== undefined) controller.setField("mode", mode);
          }}
        >
          {PROJECT_MODES.map((x) => (
            <option key={x} value={x}>{m.modes[x]}</option>
          ))}
        </select>
      </label>
      {err("/mode")}
      </div>
      <div>
      <label className="field">
        {m.fieldTimezone}
        <input disabled={submitting} value={values.timezone} onChange={(e) => controller.setField("timezone", e.target.value)} />
      </label>
      {err("/timezone")}
      </div>
      <div>
      <label className="field">
        {m.fieldPhase}
        <input disabled={submitting} value={values.phase} onChange={(e) => controller.setField("phase", e.target.value)} />
      </label>
      {err("/phase")}
      </div>
      <div>
      <label className="field">
        {m.fieldStartDate}
        <input disabled={submitting} value={values.startDate} placeholder={m.datePlaceholder} onChange={(e) => controller.setField("startDate", e.target.value)} />
      </label>
      {err("/startDate")}
      </div>
      <div>
      <label className="field">
        {m.fieldEndDate}
        <input disabled={submitting} value={values.endDate} placeholder={m.datePlaceholder} onChange={(e) => controller.setField("endDate", e.target.value)} />
      </label>
      {err("/endDate")}
      </div>
      </div>
      {fieldErrors["/ownerId"] !== undefined && <Notice tone="red">{m.fieldErrors["/ownerId"] ?? m.invalidField}</Notice>}
      {error !== null && <Notice tone="red">{m.requestFailed} ({error})</Notice>}
      <div className="project-form-actions">
        <button type="submit" className="button primary" disabled={submitting || !canSubmit}>{submitting ? m.submitting : m.submit}</button>
        <button type="button" className="button" onClick={onCancel}>{m.cancel}</button>
      </div>
    </form>
    </Panel>
  );
}

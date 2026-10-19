import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { PROJECT_MODES, ProjectCreateController, type ProjectCreateApi } from "./project-create-controller.js";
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
    fieldErrors[path] === undefined ? null : <p role="alert">{m.fieldErrors[path] ?? m.invalidField}</p>;
  return (
    <form
      aria-label={m.title}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <h3>{m.title}</h3>
      <label>
        {m.fieldCode}
        <input disabled={submitting} value={values.code} onChange={(e) => controller.setField("code", e.target.value)} />
      </label>
      {err("/code")}
      <label>
        {m.fieldName}
        <input disabled={submitting} value={values.name} onChange={(e) => controller.setField("name", e.target.value)} />
      </label>
      {err("/name")}
      <label>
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
      <label>
        {m.fieldTimezone}
        <input disabled={submitting} value={values.timezone} onChange={(e) => controller.setField("timezone", e.target.value)} />
      </label>
      {err("/timezone")}
      <label>
        {m.fieldPhase}
        <input disabled={submitting} value={values.phase} onChange={(e) => controller.setField("phase", e.target.value)} />
      </label>
      {err("/phase")}
      <label>
        {m.fieldStartDate}
        <input disabled={submitting} value={values.startDate} placeholder={m.datePlaceholder} onChange={(e) => controller.setField("startDate", e.target.value)} />
      </label>
      {err("/startDate")}
      <label>
        {m.fieldEndDate}
        <input disabled={submitting} value={values.endDate} placeholder={m.datePlaceholder} onChange={(e) => controller.setField("endDate", e.target.value)} />
      </label>
      {err("/endDate")}
      {err("/ownerId")}
      {error !== null && <p role="alert">{m.requestFailed} ({error})</p>}
      <button type="submit" disabled={submitting || !canSubmit}>{submitting ? m.submitting : m.submit}</button>
      <button type="button" onClick={onCancel}>{m.cancel}</button>
    </form>
  );
}

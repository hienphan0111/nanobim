import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Notice } from "../ui/components.js";
import "./revit-files.css";
import { desktopMessages } from "../messages.js";
import { ReferenceCreateController, type ReferenceListSink } from "./reference-create-controller.js";
import type { ProjectReferencesApi } from "./project-references-controller.js";
import { projectReferencesMessages as m } from "./project-references-messages.js";

/** One controller per project; disposed on project change, cancel and unmount. */
export function ReferenceCreateForm({ api, projectId, userId, references, onClose }: {
  api: ProjectReferencesApi;
  projectId: string;
  userId: string | null;
  references: ReferenceListSink;
  onClose: () => void;
}) {
  const [session, setSession] = useState<{ api: ProjectReferencesApi; projectId: string; controller: ReferenceCreateController } | null>(null);
  useEffect(() => {
    const controller = new ReferenceCreateController(api, projectId, userId, references);
    setSession({ api, projectId, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId, userId, references]);
  if (session === null || session.api !== api || session.projectId !== projectId) return <p>{desktopMessages.loading}</p>;
  return <CreateContent controller={session.controller} userId={userId} onClose={onClose} />;
}

function CreateContent({ controller, userId, onClose }: { controller: ReferenceCreateController; userId: string | null; onClose: () => void }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const id = useId();
  const [search, setSearch] = useState("");
  const { done } = state;
  useEffect(() => {
    if (done) onClose();
  }, [done, onClose]);
  const err = (path: string) => state.fieldErrors[path];
  const errId = (name: string) => `${id}-${name}-error`;
  const aria = (path: string, name: string) => ({
    "aria-invalid": err(path) !== undefined,
    "aria-describedby": err(path) !== undefined ? errId(name) : undefined,
  });
  const note = (path: string, name: string) =>
    err(path) !== undefined ? <small id={errId(name)} className="field-error">{err(path)}</small> : null;
  const disabled = state.saving || state.archived;
  const listed = new Set(state.sources.map((s) => s.sourceRevisionId));
  const rows = state.chosenSource !== null && !listed.has(state.chosenSource.sourceRevisionId)
    ? [state.chosenSource, ...state.sources]
    : state.sources;
  return (
    <form
      className="reference-create"
      aria-label={m.createTitle}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submit();
      }}
    >
      <h3>{m.createTitle}</h3>
      <div role="alert" className="field-error">{state.message ?? ""}</div>
      <div className="field">
        <label>
          {m.createSourceSearch}
          <input
            type="search"
            value={search}
            disabled={disabled}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
              // Search must not implicitly submit a completed create form.
              e.preventDefault();
              void controller.setDocumentSearch(search);
            }}
          />
        </label>
        <button type="button" className="button small" disabled={disabled} onClick={() => void controller.setDocumentSearch(search)}>
          {m.createSourceSearchAction}
        </button>
      </div>
      {state.documentsTruncated && <Notice tone="amber">{m.createSourcesTruncated}</Notice>}
      {state.sourcesLoading && <p>{m.createSourcesLoading}</p>}
      {state.sourcesError && (
        <Notice tone="red">
          {m.createSourcesLoadFailed}{" "}
          <button type="button" className="button small" disabled={disabled} onClick={() => void controller.setDocumentSearch(search)}>{m.createReload}</button>
        </Notice>
      )}
      <div className="field">
        <label>
          {m.createSource}
          <select
            value={state.sourceRevisionId}
            disabled={disabled}
            {...aria("/sourceRevisionId", "source")}
            onChange={(e) => controller.setSource(e.target.value)}
          >
            <option value="">{m.createSourcePlaceholder}</option>
            {rows.map((s) => (
              <option key={s.sourceRevisionId} value={s.sourceRevisionId}>{s.code} — {s.name}</option>
            ))}
          </select>
        </label>
        {note("/sourceRevisionId", "source")}
        {!state.sourcesLoading && !state.sourcesError && rows.length === 0 && <span> {m.createSourcesEmpty}</span>}
      </div>
      <div className="field">
        <label>
          {m.createCode}
          <input value={state.code} disabled={disabled} {...aria("/code", "code")} onChange={(e) => controller.setCode(e.target.value)} />
        </label>
        {note("/code", "code")}
      </div>
      <div className="field">
        <label>
          {m.createTitleField}
          <input value={state.title} disabled={disabled} {...aria("/title", "title")} onChange={(e) => controller.setTitle(e.target.value)} />
        </label>
        {note("/title", "title")}
      </div>
      <div className="field">
        <label>
          {m.createCategory}
          <select value={state.category} disabled={disabled} {...aria("/category", "category")} onChange={(e) => controller.setCategory(e.target.value)}>
            <option value="">{m.createCategoryPlaceholder}</option>
            {m.categoryOptions.map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        {note("/category", "category")}
      </div>
      <div className="field">
        <label>
          {m.createDiscipline}
          <input value={state.discipline} disabled={disabled} {...aria("/discipline", "discipline")} onChange={(e) => controller.setDiscipline(e.target.value)} />
        </label>
        {note("/discipline", "discipline")}
      </div>
      <div className="field">
        <label>
          {m.createEffectiveDate}
          <input type="date" value={state.effectiveDate} disabled={disabled} {...aria("/effectiveDate", "date")} onChange={(e) => controller.setEffectiveDate(e.target.value)} />
        </label>
        {note("/effectiveDate", "date")}
      </div>
      <div className="field">
        <label>
          {m.createOwner}
          <select value={state.ownerId} disabled={disabled} {...aria("/ownerId", "owner")} onChange={(e) => controller.setOwner(e.target.value)}>
            <option value="">{m.createOwnerPlaceholder}</option>
            {state.owners.map((o) => (
              <option key={o} value={o}>{o === userId ? `${o} ${m.createOwnerYou}` : o}</option>
            ))}
          </select>
        </label>
        {note("/ownerId", "owner")}
      </div>
      {state.ownersTruncated && <Notice tone="amber">{m.createOwnersTruncated}</Notice>}
      {state.ownersLoading && <p>{m.createOwnersLoading}</p>}
      {state.ownersError && (
        <Notice tone="red">
          {m.createOwnersLoadFailed}{" "}
          <button type="button" className="button small" disabled={disabled} onClick={() => void controller.loadOwners()}>{m.createReload}</button>
        </Notice>
      )}
      <Notice tone="blue">{m.createDualControl}</Notice>
      <div className="button-row">
        <button type="submit" className="button primary" disabled={!state.canSubmit}>{state.saving ? m.createSubmitting : m.createSubmit}</button>
        <button type="button" className="button" onClick={onClose}>{m.createCancel}</button>
      </div>
    </form>
  );
}

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { useActionGate } from "../network-status.js";
import type { PageProps } from "./registry.js";
import {
  KNOWN_CONFIG_KEYS,
  ProjectConfigController,
  ROUNDING_MODES,
  type ConfigValue,
  type ProjectConfigApi,
  type ProjectConfigState,
} from "./project-config-controller.js";
import { BasisVersionsSection } from "./basis-versions.js";
import "./project-settings.css";
import type { BasisProposeApi } from "./basis-propose-controller.js";
import type { BasisDecisionApi } from "./basis-decision-controller.js";
import type { BasisVersionsApi } from "./basis-versions-controller.js";
import { Badge, type Tone, EmptyState, Notice, PageHeading, Panel } from "../ui/components.js";
import { configKeyLabels, configOriginLabels, projectSettingsMessages as m } from "./project-settings-messages.js";

// Config origin -> badge tone; unknown origins stay gray with their own text.
const originTones: Readonly<Record<string, Tone>> = { TENANT_DEFAULT: "gray", PROJECT_OVERRIDE: "blue" };
const originTone = (origin: string): Tone => (Object.hasOwn(originTones, origin) ? originTones[origin]! : "gray");

const keyLabel = (key: string): string => (Object.hasOwn(configKeyLabels, key) ? configKeyLabels[key]! : key);
const originLabel = (origin: string): string =>
  Object.hasOwn(configOriginLabels, origin) ? configOriginLabels[origin as keyof typeof configOriginLabels] : `${origin} (${m.unknownOrigin})`;

export function ProjectSettingsPage({ api, project, bootstrap, preferences, offlineDecision }: PageProps) {
  const current = useSyncExternalStore(project.subscribe, project.getState, project.getState);
  if (current === null) {
    return (
      <>
        <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
        <EmptyState title={m.selectProjectHint}>
          <a href="#/project-management">{m.selectProject}</a>
        </EmptyState>
      </>
    );
  }
  // Sign-out drops the whole view, and with it the controller and its rendered config.
  if (bootstrap.authState !== "SIGNED_IN") return null;
  return (
    <>
      <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
      <ProjectSettingsView key={current.projectId} api={api} projectId={current.projectId} userId={bootstrap.userId} preferences={preferences} offlineDecision={offlineDecision} />
    </>
  );
}

function ProjectSettingsView({ api, projectId, userId, preferences, offlineDecision }: {
  api: ProjectConfigApi & BasisVersionsApi & BasisProposeApi & BasisDecisionApi;
  projectId: string;
  userId: string | null | undefined;
  preferences: PageProps["preferences"];
  offlineDecision: PageProps["offlineDecision"];
}) {
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const [session, setSession] = useState<{ controller: ProjectConfigController; projectId: string } | null>(null);
  useEffect(() => {
    const controller = new ProjectConfigController(api, projectId, { canSubmit });
    setSession({ controller, projectId });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId, canSubmit]);
  useEffect(() => {
    session?.controller.refreshAvailability();
  }, [session, blocked]);
  if (session === null || session.projectId !== projectId) return <p>{desktopMessages.loading}</p>;
  return <ConfigContent controller={session.controller} blocked={blocked} canSubmit={canSubmit} api={api} projectId={projectId} userId={userId} preferences={preferences} />;
}

function ConfigContent({ controller, blocked, canSubmit, api, projectId, userId, preferences }: {
  controller: ProjectConfigController;
  blocked: boolean;
  canSubmit: () => boolean;
  api: BasisVersionsApi & BasisProposeApi & BasisDecisionApi;
  projectId: string;
  userId: string | null | undefined;
  preferences: PageProps["preferences"];
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { version } = state;
  const [savedSequence, setSavedSequence] = useState<number | null>(null);
  const lastId = useRef<string | null>(null);
  useEffect(() => {
    const id = version?.id ?? null;
    if (state.saving || Object.keys(state.draft).length > 0 || state.reason !== "") {
      setSavedSequence(null);
    } else if (lastId.current !== null && id !== null && id !== lastId.current && state.message === null) {
      setSavedSequence(version?.sequence ?? null);
    }
    lastId.current = id;
  }, [version, state.message, state.saving, state.draft, state.reason]);
  let status = state.message ?? "";
  if (!status && state.saving) status = m.saving;
  if (!status && blocked) status = m.offline;
  if (!status && savedSequence !== null) status = `${m.saved} ${savedSequence}`;
  let statusTone: "blue" | "amber" | "red" = "blue";
  if (blocked) statusTone = "amber";
  if (state.message !== null) statusTone = "red";
  return (
    <>
      <div className="settings-grid">
      <Panel title={m.effectiveTitle}>
        <div role="status" aria-live="polite">
          {status !== "" && <Notice tone={statusTone}>{status}</Notice>}
          {Object.entries(state.fieldErrors).map(([key, error]) => (
            <p key={key}>{keyLabel(key)}: {error}</p>
          ))}
        </div>
        {state.status === "loading" && version === null && <p>{desktopMessages.loading}</p>}
        {version !== null && (
          <>
            <p>{m.sequence}: {version.sequence}</p>
            <p>{m.hash}: <span title={version.effectiveHash}>{version.effectiveHash.slice(0, 12)}</span></p>
            <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">{m.colKey}</th>
                  <th scope="col">{m.colValue}</th>
                  <th scope="col">{m.colOrigin}</th>
                </tr>
              </thead>
              <tbody>
                {version.values.map((v) => (
                  <tr key={v.key}>
                    <td>{keyLabel(v.key)}</td>
                    <td>{String(v.value)}</td>
                    <td><Badge tone={originTone(v.origin)}>{originLabel(v.origin)}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </>
        )}
      </Panel>
      {version !== null && (
        <Panel title={m.publishTitle}>
          <PublishForm controller={controller} state={state} blocked={blocked} />
        </Panel>
      )}
      </div>
      <Panel title={m.basisTitle}>
        <BasisVersionsSection api={api} projectId={projectId} userId={userId} preferences={preferences} blocked={blocked} canSubmit={canSubmit} />
      </Panel>
    </>
  );
}

function PublishForm({ controller, state, blocked }: { controller: ProjectConfigController; state: ProjectConfigState; blocked: boolean }) {
  const disabled = state.saving || state.archived;
  const effective = (key: string): ConfigValue | undefined => state.version?.values.find((v) => v.key === key)?.value;
  const shown = (key: string): ConfigValue | null | undefined => (key in state.draft ? (state.draft[key] as ConfigValue | null) : effective(key));
  const reasonOk = state.reason.trim().length >= 1;
  return (
    <form
      aria-label={m.publishTitle}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.publish();
      }}
    >
      {KNOWN_CONFIG_KEYS.map((key) => {
        const id = `config-${key}`;
        const errorId = `${id}-error`;
        const error = state.fieldErrors[key];
        const value = shown(key);
        const describedBy = error ? errorId : undefined;
        return (
          <div key={key}>
            <label className="field" htmlFor={id}>
              {keyLabel(key)}
              {key === "rounding.mode" ? (
                <select
                  id={id}
                  value={typeof value === "string" ? value : ""}
                  disabled={disabled}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={describedBy}
                  onChange={(e) => controller.setValue(key, e.target.value)}
                >
                  {value === null || value === undefined ? <option value="" disabled>—</option> : null}
                  {ROUNDING_MODES.map((mode) => <option key={mode} value={mode}>{mode}</option>)}
                </select>
              ) : (
                <input
                  id={id}
                  type="number"
                  min={0}
                  max={6}
                  step={1}
                  value={typeof value === "number" && !Number.isNaN(value) ? value : ""}
                  disabled={disabled}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={describedBy}
                  onChange={(e) => controller.setValue(key, e.target.value === "" ? Number.NaN : Number(e.target.value))}
                />
              )}
            </label>
            <button type="button" className="button small ghost" disabled={disabled} onClick={() => controller.useDefault(key)}>{m.useDefault}</button>
            {value === null && <span> {m.defaultChosen}</span>}
            {error && <Notice tone="red">{<span id={errorId}>{error}</span>}</Notice>}
          </div>
        );
      })}
      {state.unknown.map((u) => (
        <p key={u.key}>{u.key}: {String(u.value)}</p>
      ))}
      <label className="field" htmlFor="config-reason">
      {m.reason}
      <textarea
        id="config-reason"
        required
        maxLength={2000}
        value={state.reason}
        disabled={disabled}
        aria-invalid={state.reason.length > 0 && !reasonOk ? true : undefined}
        onChange={(e) => controller.setReason(e.target.value)}
      />
      </label>
      <button type="submit" className="button primary" disabled={!state.canPublish || blocked}>{state.saving ? m.saving : m.submit}</button>
    </form>
  );
}

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { PageProps } from "./registry.js";
import type { RevitContext } from "./revit-connection-controller.js";
import { RevitConnectionSection, RevitConnectionSignedOut } from "./revit-connection.js";
import {
  SnapshotController,
  type SnapshotDeps,
  type SnapshotView,
} from "./snapshot-controller.js";
import {
  DEFAULT_FIELDS,
  parseLines,
  validateFields,
  validateUniqueIds,
  type SnapshotScopeKind,
} from "./snapshot-form.js";
import { load, save } from "./snapshot-last-used.js";
import { snapshotErrorMessage, snapshotMessages as m } from "./snapshot-messages.js";
import { checkRunSectionMessages as csm } from "./check-run-messages.js";
import { CheckRunSection } from "./check-run-section.js";
import { ModelRulesSection } from "./model-rules-section.js";
import { CaptureSection } from "./capture-section.js";
import { EMPTY_DIRECTORY, MemberDirectory } from "./member-directory.js";
import { IssueFromCaptureController, type IssueFromCaptureApi } from "./issue-from-capture-controller.js";
import { CaptureController } from "./capture-controller.js";
import { FocusController, localFocusSend } from "./focus-controller.js";
import { SnapshotPublishController } from "./snapshot-publish-controller.js";
import { snapshotPublishErrorMessage, snapshotPublishMessages as pm, snapshotPublishSuccessLines } from "./snapshot-publish-messages.js";
import { SnapshotResultView } from "./snapshot-result.js";
import { captureMessages } from "./capture-messages.js";
import { Notice, PageHeading, Panel } from "../ui/components.js";
import "./model-check.css";

type OpenDocument = BridgeResult<"local.listOpenDocuments">["items"][number];

export interface ModelOption {
  /** Opaque row id used as the <option> value; never derived from Revit identifiers. */
  id: string;
  label: string;
  active: boolean;
  context: RevitContext;
}

/** Contexts with a matching open document, joined on (sessionId, documentKey). */
export function joinModelOptions(
  contexts: readonly RevitContext[],
  openDocs: readonly Pick<OpenDocument, "sessionId" | "documentKey" | "displayName" | "active">[],
): ModelOption[] {
  const options: ModelOption[] = [];
  for (const context of contexts) {
    const doc = openDocs.find((d) => d.sessionId === context.sessionId && d.documentKey === context.documentKey);
    if (doc === undefined) continue;
    options.push({
      id: String(options.length),
      label: doc.active ? `${doc.displayName} ${m.activeSuffix}` : doc.displayName,
      active: doc.active,
      context,
    });
  }
  return options;
}

const contextKey = (c: RevitContext): string => [c.sessionId, c.documentKey, c.bindingId, c.epoch].join("\u0000");
const identityKey = (c: RevitContext): string => [c.sessionId, c.documentKey, c.bindingId].join("\u0000");
const contextsKey = (cs: readonly RevitContext[]): string => cs.map(contextKey).join("\u0001");

function safeStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

const defaultVisibility = {
  isVisible: () => document.visibilityState !== "hidden",
  subscribe(cb: () => void) {
    document.addEventListener("visibilitychange", cb);
    return () => document.removeEventListener("visibilitychange", cb);
  },
};

const defaultClock = {
  setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const IDLE: SnapshotView = { kind: "IDLE" };
const subscribeNone = () => () => undefined;
const idleView = (): SnapshotView => IDLE;

const KIND_LABELS: ReadonlyArray<readonly [SnapshotScopeKind, string]> = [
  ["SELECTED_ELEMENTS", m.scopeSelection],
  ["ACTIVE_VIEW", m.scopeActiveView],
  ["EXPLICIT_IDS", m.scopeUniqueIds],
];

function idsError(text: string): string | null {
  const r = validateUniqueIds(text);
  if (r.ok) return null;
  return r.error === "EMPTY" ? m.uniqueIdsTooFew : m.uniqueIdsTooMany;
}

function fieldsError(text: string): string | null {
  const r = validateFields(text);
  if (r.ok) return null;
  if (r.error === "EMPTY") return m.fieldsTooFew;
  if (r.error === "TOO_MANY") return m.fieldsTooMany;
  return m.fieldInvalid(r.error.invalidLine, r.error.text);
}

export interface ModelCheckTestSeams {
  /** Overrides for the snapshot controller's clock / visibility / id source. */
  deps?: Partial<Omit<SnapshotDeps, "api">>;
  storage?: Pick<Storage, "getItem" | "setItem">;
}

export function ModelCheckPage({ api, bootstrap, project, refreshBootstrap, deps, storage }: PageProps & ModelCheckTestSeams) {
  const current = useSyncExternalStore(project.subscribe, project.getState, project.getState);
  if (bootstrap.authState !== "SIGNED_IN") {
    return (
      <div className="model-check-page">
        <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
        <Notice tone="amber">{m.signedOut}</Notice>
      </div>
    );
  }
  if (current === null) {
    return (
      <div className="model-check-page">
        <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
        <Panel label={m.title}>
          <p>{m.noProject}</p>
          <a className="link-button" href="#/project-management">{m.projectCatalogLink}</a>
        </Panel>
      </div>
    );
  }
  const { localHandshake, localContext } = api.local;
  const localEnabled =
    bootstrap.enabledMethods.includes("local.localHandshake") &&
    bootstrap.enabledMethods.includes("local.localContext");
  return (
    <ModelCheckBody
      api={api}
      bootstrap={bootstrap}
      projectId={current.projectId}
      timezone={current.timezone}
      refreshBootstrap={refreshBootstrap}
      localEnabled={localEnabled && localHandshake !== undefined && localContext !== undefined}
      deps={deps}
      storage={storage}
    />
  );
}

function ModelCheckBody({ api, bootstrap, projectId, timezone, refreshBootstrap, localEnabled, deps, storage }: {
  api: PageProps["api"];
  bootstrap: PageProps["bootstrap"];
  projectId: string;
  timezone: string;
  refreshBootstrap?: PageProps["refreshBootstrap"];
  localEnabled: boolean;
} & ModelCheckTestSeams) {
  const userId = bootstrap.userId;
  // Member names for the issue forms; until it loads they keep the user id field.
  const [directory, setDirectory] = useState<MemberDirectory>(EMPTY_DIRECTORY);
  useEffect(() => {
    const next = new MemberDirectory(api, userId);
    setDirectory(next);
    void next.load(projectId);
    return () => next.dispose();
  }, [api, projectId, userId]);
  const [store] = useState(() => storage ?? safeStorage());
  const [initial] = useState(() => load(store, userId));
  const [kind, setKind] = useState<SnapshotScopeKind>(initial?.kind ?? "SELECTED_ELEMENTS");
  const [fieldsText, setFieldsText] = useState((initial?.fields ?? DEFAULT_FIELDS).join("\n"));
  const [idsText, setIdsText] = useState("");
  const [ranFields, setRanFields] = useState<readonly string[]>(initial?.fields ?? DEFAULT_FIELDS);

  const [contexts, setContexts] = useState<RevitContext[]>([]);
  const [openDocs, setOpenDocs] = useState<readonly OpenDocument[]>([]);
  const [listFailed, setListFailed] = useState(false);
  const [pickedIdentity, setPickedIdentity] = useState<string | null>(null);
  const lastKey = useRef("");
  const listGeneration = useRef(0);
  const apiRef = useRef(api);
  apiRef.current = api;
  // A listOpenDocuments reply that lands after unmount is dropped like any stale generation.
  useEffect(
    () => () => {
      listGeneration.current += 1;
    },
    [],
  );

  const onContexts = (next: RevitContext[]) => {
    const key = contextsKey(next);
    if (key === lastKey.current) return;
    lastKey.current = key;
    const generation = ++listGeneration.current;
    setContexts(next);
    if (next.length === 0) {
      setOpenDocs([]);
      setListFailed(false);
      return;
    }
    void (async () => {
      let docs: readonly OpenDocument[] = [];
      let failed = false;
      try {
        const frame = await apiRef.current.local.listOpenDocuments({});
        if ("error" in frame) failed = true;
        else docs = frame.result.items;
      } catch {
        failed = true;
      }
      if (generation !== listGeneration.current) return;
      setOpenDocs(docs);
      setListFailed(failed);
    })();
  };

  const options = joinModelOptions(contexts, openDocs);
  const picked = options.find((o) => identityKey(o.context) === pickedIdentity) ?? null;
  const onlyOption = options.length === 1 ? options[0] : undefined;

  // Preselect a lone model; drop a pick whose context disappeared.
  useEffect(() => {
    if (pickedIdentity !== null && picked === null) setPickedIdentity(null);
    else if (pickedIdentity === null && onlyOption !== undefined) setPickedIdentity(identityKey(onlyOption.context));
  }, [pickedIdentity, picked, onlyOption]);

  const [controller, setController] = useState<SnapshotController | null>(null);
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const { startSnapshot, getSnapshotPage } = api.local;
  useEffect(() => {
    const c = new SnapshotController({
      api: { startSnapshot, getSnapshotPage },
      clock: defaultClock,
      visibility: defaultVisibility,
      newIntentId: () => crypto.randomUUID(),
      ...depsRef.current,
    });
    setController(c);
    return () => {
      c.dispose();
      setController(null);
    };
  }, [startSnapshot, getSnapshotPage]);

  const pickedContext = picked?.context ?? null;
  useEffect(() => {
    controller?.setTarget(pickedContext === null ? null : { projectId, context: pickedContext });
  }, [controller, projectId, pickedContext]);

  const { captureViewpoint, getViewpointImage } = api.local;
  const [captureController] = useState(
    () =>
      new CaptureController({
        api: { captureViewpoint, getViewpointImage },
        newIntentId: () => crypto.randomUUID(),
        ...(depsRef.current?.hashScope === undefined ? {} : { hashScope: depsRef.current.hashScope }),
      }),
  );
  const { focusViewpoint } = api.local;
  const [focusController] = useState(
    () => new FocusController({ send: localFocusSend({ focusViewpoint }), newIntentId: () => crypto.randomUUID() }),
  );
  // Resolved at call time through apiRef so a page without the issue bridge entries still mounts.
  const [issueApi] = useState<IssueFromCaptureApi>(() => ({
    assets: { uploadViewpointImage: (...a) => apiRef.current.assets.uploadViewpointImage(...a) },
    shared: {
      finalizeUpload: (...a) => apiRef.current.shared.finalizeUpload(...a),
      createViewpoint: (...a) => apiRef.current.shared.createViewpoint(...a),
      createIssue: (...a) => apiRef.current.shared.createIssue(...a),
    },
  }));
  const [issueController] = useState(() => new IssueFromCaptureController(issueApi));
  const pickedKey = pickedContext === null ? null : identityKey(pickedContext);
  useEffect(() => {
    captureController.reset();
    focusController.reset();
    issueController.reset();
  }, [captureController, focusController, issueController, projectId, pickedKey]);
  const pickedDoc =
    pickedContext === null
      ? undefined
      : openDocs.find((d) => d.sessionId === pickedContext.sessionId && d.documentKey === pickedContext.documentKey);

  const view = useSyncExternalStore(
    controller?.subscribe ?? subscribeNone,
    controller?.getState ?? idleView,
    controller?.getState ?? idleView,
  );
  const publishApiRef = useRef(api);
  publishApiRef.current = api;
  const [publishController] = useState(
    () => new SnapshotPublishController({ publishSnapshot: (...a) => publishApiRef.current.desktop.publishSnapshot(...a) }),
  );
  const publishState = useSyncExternalStore(publishController.subscribe, publishController.getState, publishController.getState);
  // A new snapshot (view change) or another project/model drops the publish status and any in-flight reply.
  useEffect(() => {
    publishController.reset();
  }, [publishController, view, projectId, pickedKey]);
  const publishEnabled = bootstrap.enabledMethods.includes("desktop.publishSnapshot");
  const canPublish = publishEnabled && view.kind === "DONE" && (view.state === "COMPLETE" || view.state === "PARTIAL");
  const publish = () => {
    const request = controller?.getRequest() ?? null;
    if (request === null) return;
    void publishController.publish({ projectId, ...request });
  };
  const running = view.kind === "STARTING" || view.kind === "READING";

  const idsMsg = kind === "EXPLICIT_IDS" ? idsError(idsText) : null;
  const fieldsMsg = fieldsError(fieldsText);
  const valid = idsMsg === null && fieldsMsg === null;
  const showHint = picked !== null && !picked.active && kind !== "EXPLICIT_IDS";

  const run = () => {
    const fields = validateFields(fieldsText);
    if (controller === null || picked === null || !fields.ok || running) return;
    save(store, userId, { kind, fields: fields.values });
    setRanFields(fields.values);
    controller.run({ kind, elementRefs: kind === "EXPLICIT_IDS" ? parseLines(idsText) : [], fields: fields.values });
  };

  const revitApi = { localHandshake: api.local.localHandshake, localContext: api.local.localContext };

  return (
    <div className="model-check-page">
      <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
      <Panel label={m.modelLabel}>
        {localEnabled ? (
          <RevitConnectionSection
            api={revitApi}
            bootstrap={{ agentState: bootstrap.agentState ?? "OFFLINE", agentBuildHash: bootstrap.agentBuildHash ?? null }}
            projectId={projectId}
            timezone={timezone}
            refreshBootstrap={refreshBootstrap}
            onContexts={onContexts}
          />
        ) : (
          <RevitConnectionSignedOut />
        )}
        {options.length === 0 ? (
          <div>
            <p>{m.noModels}</p>
            {listFailed && <Notice tone="red">{snapshotErrorMessage("UNKNOWN")}</Notice>}
            <a className="link-button" href="#/project">{m.modelsPageLink}</a>
          </div>
        ) : (
          <div className="field">
            <label htmlFor="model-check-model">{m.modelLabel}</label>
            <select
              id="model-check-model"
              className="filter"
              value={picked?.id ?? ""}
              onChange={(e) => {
                const o = options.find((x) => x.id === e.target.value);
                setPickedIdentity(o === undefined ? null : identityKey(o.context));
              }}
            >
              <option value="" />
              {options.map((o) => (
                <option key={o.id} value={o.id}>{o.label}</option>
              ))}
            </select>
          </div>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <fieldset className="model-check-scope" aria-describedby={showHint ? "model-check-hint" : undefined}>
            <legend>{m.scopeLegend}</legend>
            {KIND_LABELS.map(([value, label]) => (
              <label key={value} className="check-label">
                <input type="radio" name="model-check-scope" value={value} checked={kind === value} onChange={() => setKind(value)} />
                {label}
              </label>
            ))}
          </fieldset>
          {showHint && <p id="model-check-hint" className="model-check-hint">{m.notActiveHint}</p>}
          <div className="form-grid">
            {kind === "EXPLICIT_IDS" && (
              <label className="field" htmlFor="model-check-ids">
                <span>{m.uniqueIdsLabel}</span>
                <textarea
                  id="model-check-ids"
                  value={idsText}
                  onChange={(e) => setIdsText(e.target.value)}
                  aria-invalid={idsMsg !== null}
                  aria-describedby={idsMsg !== null ? "model-check-ids-error" : undefined}
                  spellCheck={false}
                />
                {idsMsg !== null && <small id="model-check-ids-error">{idsMsg}</small>}
              </label>
            )}
            <label className="field" htmlFor="model-check-fields">
              <span>{m.fieldsLabel}</span>
              <textarea
                id="model-check-fields"
                value={fieldsText}
                onChange={(e) => setFieldsText(e.target.value)}
                aria-invalid={fieldsMsg !== null}
                aria-describedby={fieldsMsg !== null ? "model-check-fields-error" : undefined}
                spellCheck={false}
              />
              {fieldsMsg !== null && <small id="model-check-fields-error">{fieldsMsg}</small>}
            </label>
          </div>
          <button type="submit" className="button primary" disabled={!valid || picked === null || controller === null || running}>
            {running ? m.running : m.run}
          </button>
        </form>
      </Panel>
      {pickedContext !== null && (
        <Panel label={captureMessages.sectionTitle}>
          <CaptureSection
            controller={captureController}
            focusController={focusController}
            projectId={projectId}
            timezone={timezone}
            context={pickedContext}
            activeView={pickedDoc?.activeView}
            issueController={issueController}
            issueApi={issueApi}
            userId={userId}
            modelName={pickedDoc?.displayName}
            directory={directory}
          />
        </Panel>
      )}
      <Panel title={m.tableCaption}>
        <SnapshotResultView view={view} fields={ranFields} published={publishState.kind === "PUBLISHED"} />
        {canPublish && (
          <div className="model-check-publish">
            <button type="button" className="button" disabled={publishState.kind === "PUBLISHING"} onClick={publish}>
              {publishState.kind === "PUBLISHING" ? pm.publishing : pm.button}
            </button>
            {publishState.kind === "PUBLISHED" &&
              snapshotPublishSuccessLines(publishState.snapshot.elementCount, publishState.snapshot.state).map((line, i) => (
                <Notice key={line} tone={i === 0 ? "blue" : "amber"}>{line}</Notice>
              ))}
            {publishState.kind === "FAILED" && <Notice tone="red">{snapshotPublishErrorMessage(publishState.code)}</Notice>}
          </div>
        )}
      </Panel>
      {(bootstrap.enabledMethods.includes("shared.startCheck") || bootstrap.enabledMethods.includes("shared.listCheckRuns")) && (
        <Panel label={csm.title}>
          <CheckRunSection
            api={api}
            projectId={projectId}
            timezone={timezone}
            snapshot={publishState.kind === "PUBLISHED" ? { id: publishState.snapshot.id, scope: publishState.snapshot.scope, bindingId: publishState.snapshot.bindingId } : null}
            startEnabled={bootstrap.enabledMethods.includes("shared.startCheck")}
            resumeEnabled={bootstrap.enabledMethods.includes("shared.listCheckRuns")}
            rulesetEnabled={bootstrap.enabledMethods.includes("shared.listRulesetVersions")}
            modelKey={pickedKey}
            userId={userId}
            directory={directory}
          />
        </Panel>
      )}
      <Panel title={csm.localLabel}>
        <ModelRulesSection view={view} fields={ranFields} running={running} />
      </Panel>
    </div>
  );
}
